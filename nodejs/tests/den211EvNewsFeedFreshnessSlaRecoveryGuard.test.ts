import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG,
  FreshnessSlaRecoveryError,
  FreshnessSlaRecoveryGuard,
  InMemoryFreshnessSuppressionAuditStore,
  loadFreshnessSlaRecoveryConfig,
  type FreshnessDigestRequest,
  type FreshnessSuppressionAuditStorePort,
} from "../src/services/freshnessSlaRecoveryGuard.js";

function sampleDigest(overrides: Partial<FreshnessDigestRequest> = {}): FreshnessDigestRequest {
  return {
    digestId: "digest-ev-2027-01-02",
    idempotencyKey: "idem-digest-ev-2027-01-02",
    evaluatedAt: "2027-01-02T18:00:00.000Z",
    articles: [
      {
        articleId: "art-1",
        sourceId: "src-ev-1",
        title: "Battery swapping station reaches 5-minute turnaround in Istanbul",
        url: "https://example.com/ev/battery-swap-5min",
        publishedAt: "2027-01-02T16:30:00.000Z",
      },
      {
        articleId: "art-2",
        sourceId: "src-ev-2",
        title: "Stale 48-hour-old EV subsidy recap suppressed past SLA window",
        url: "https://example.com/ev/stale-subsidy-recap",
        publishedAt: "2026-12-31T10:00:00.000Z",
      },
      {
        articleId: "art-3",
        sourceId: "src-ev-3",
        title: "Article missing publishedAt metadata",
        url: "https://example.com/ev/missing-timestamp",
        publishedAt: null,
      },
      {
        articleId: "art-4",
        sourceId: "src-ev-4",
        title: "Article with malformed timestamp string",
        url: "https://example.com/ev/invalid-timestamp",
        publishedAt: "not-a-real-date",
      },
      {
        articleId: "art-5",
        sourceId: "src-ev-5",
        title: "Article dated far in the future exceeding clock skew ceiling",
        url: "https://example.com/ev/future-skew",
        publishedAt: "2027-01-02T22:00:00.000Z",
      },
    ],
    ...overrides,
  };
}

describe("DEN-211: EV news feed freshness SLA check & stale-article suppression recovery guard", () => {
  it("loads Twelve-Factor recovery defaults and validates overrides fail-closed", () => {
    expect(loadFreshnessSlaRecoveryConfig({})).toEqual(DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG);

    const custom = loadFreshnessSlaRecoveryConfig({
      DEN_FEED_FRESHNESS_RECOVERY_SLA_HOURS: "12",
      DEN_FEED_FRESHNESS_RECOVERY_MAX_FUTURE_SKEW_MINUTES: "10",
      DEN_FEED_FRESHNESS_RECOVERY_MAX_ARTICLES_PER_DIGEST: "25",
      DEN_FEED_FRESHNESS_RECOVERY_MAX_RETRIES: "4",
      DEN_FEED_FRESHNESS_RECOVERY_RETRY_BASE_MS: "50",
      DEN_FEED_FRESHNESS_RECOVERY_RETRY_MAX_MS: "400",
      DEN_FEED_FRESHNESS_RECOVERY_CIRCUIT_FAILURE_THRESHOLD: "5",
      DEN_FEED_FRESHNESS_RECOVERY_CIRCUIT_COOLDOWN_MS: "15000",
    });
    expect(custom).toEqual({
      slaHours: 12,
      maxFutureSkewMinutes: 10,
      maxArticlesPerDigest: 25,
      maxRetries: 4,
      retryBaseMs: 50,
      retryMaxMs: 400,
      circuitFailureThreshold: 5,
      circuitCooldownMs: 15_000,
    });

    // Blank strings fall back to defaults
    expect(
      loadFreshnessSlaRecoveryConfig({
        DEN_FEED_FRESHNESS_RECOVERY_SLA_HOURS: "   ",
        DEN_FEED_FRESHNESS_RECOVERY_MAX_RETRIES: "",
      }),
    ).toEqual(DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG);

    // Out-of-bounds or non-integer values fail closed
    expect(() =>
      loadFreshnessSlaRecoveryConfig({ DEN_FEED_FRESHNESS_RECOVERY_SLA_HOURS: "0" }),
    ).toThrowError(FreshnessSlaRecoveryError);
    expect(() =>
      loadFreshnessSlaRecoveryConfig({ DEN_FEED_FRESHNESS_RECOVERY_MAX_RETRIES: "abc" }),
    ).toThrowError(FreshnessSlaRecoveryError);
    expect(() =>
      loadFreshnessSlaRecoveryConfig({
        DEN_FEED_FRESHNESS_RECOVERY_RETRY_BASE_MS: "500",
        DEN_FEED_FRESHNESS_RECOVERY_RETRY_MAX_MS: "100",
      }),
    ).toThrowError(FreshnessSlaRecoveryError);
  });

  it("evaluates SLA freshness window, suppresses stale/missing/invalid/future-skew articles, and recovers from transient store failures with bounded exponential backoff", async () => {
    const store = new InMemoryFreshnessSuppressionAuditStore();
    store.injectTransientFailures(2);
    const sleeps: number[] = [];
    const guard = new FreshnessSlaRecoveryGuard(
      store,
      {
        ...DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG,
        maxRetries: 3,
        retryBaseMs: 20,
        retryMaxMs: 100,
      },
      {
        now: () => new Date("2027-01-02T18:00:00.000Z"),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );

    const result = await guard.evaluateAndPersist(sampleDigest());

    expect(result.deduplicated).toBe(false);
    expect(result.admittedArticles).toHaveLength(1);
    expect(result.admittedArticles[0]).toMatchObject({
      articleId: "art-1",
      reasonCode: "FRESH_ADMITTED",
      ageMinutes: 90,
    });
    expect(result.suppressedArticles).toHaveLength(4);
    expect(result.suppressedArticles.map((item) => item.reasonCode)).toEqual([
      "STALE_ARTICLE",
      "MISSING_TIMESTAMP",
      "INVALID_TIMESTAMP",
      "FUTURE_SKEW_EXCEEDED",
    ]);
    expect(result.recovery).toMatchObject({
      attempts: 3,
      recoveredAfterTransientFailure: true,
      retryDelaysMs: [20, 40],
      rollbackExecuted: true,
      circuitStateBefore: "closed",
      circuitStateAfter: "closed",
    });
    expect(sleeps).toEqual([20, 40]);
    expect(store.listAuditRecords()).toHaveLength(1);
    expect(store.getRollbackCount()).toBe(2);
  });

  it("fails closed with explicit error codes on untrusted or malformed payloads without touching the store", async () => {
    const store = new InMemoryFreshnessSuppressionAuditStore();
    const guard = new FreshnessSlaRecoveryGuard(store, {
      ...DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG,
      maxArticlesPerDigest: 2,
    });

    await expect(guard.evaluateAndPersist(null as never)).rejects.toMatchObject({
      code: "INVALID_REQUEST",
      statusCode: 400,
      retryable: false,
    });

    const polluted = JSON.parse(
      '{"digestId":"d1","idempotencyKey":"k1","evaluatedAt":"2027-01-02T18:00:00.000Z","articles":[{"articleId":"a1","sourceId":"s1","title":"OK","url":"https://example.com/a","publishedAt":"2027-01-02T17:00:00.000Z"}],"__proto__":{"x":1}}',
    );
    await expect(guard.evaluateAndPersist(polluted)).rejects.toMatchObject({
      code: "PROTOTYPE_POLLUTION",
      statusCode: 400,
    });

    await expect(
      guard.evaluateAndPersist(sampleDigest({ digestId: "   " })),
    ).rejects.toMatchObject({ code: "INVALID_DIGEST_ID" });

    await expect(
      guard.evaluateAndPersist(sampleDigest({ idempotencyKey: "bad\u0000key" })),
    ).rejects.toMatchObject({ code: "INVALID_IDEMPOTENCY_KEY" });

    await expect(
      guard.evaluateAndPersist(sampleDigest({ evaluatedAt: "not-a-timestamp" })),
    ).rejects.toMatchObject({ code: "INVALID_EVALUATED_AT" });

    await expect(
      guard.evaluateAndPersist(sampleDigest({ articles: [] })),
    ).rejects.toMatchObject({ code: "EMPTY_ARTICLES" });

    await expect(guard.evaluateAndPersist(sampleDigest())).rejects.toMatchObject({
      code: "MAX_ARTICLES_EXCEEDED",
    });

    await expect(
      guard.evaluateAndPersist(
        sampleDigest({
          articles: [
            {
              articleId: "a-xss",
              sourceId: "s1",
              title: "<script>alert(1)</script> EV news",
              url: "https://example.com/ev/xss",
              publishedAt: "2027-01-02T17:00:00.000Z",
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARTICLE_TITLE" });

    await expect(
      guard.evaluateAndPersist(
        sampleDigest({
          articles: [
            {
              articleId: "a-url",
              sourceId: "s1",
              title: "Valid title",
              url: "javascript:alert(1)",
              publishedAt: "2027-01-02T17:00:00.000Z",
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARTICLE_URL" });

    await expect(
      guard.evaluateAndPersist(
        sampleDigest({
          articles: [
            {
              articleId: "a-cred-url",
              sourceId: "s1",
              title: "Valid title",
              url: "https://user:pass@example.com/ev",
              publishedAt: "2027-01-02T17:00:00.000Z",
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARTICLE_URL" });

    expect(store.listAuditRecords()).toHaveLength(0);
    expect(guard.getCircuitSnapshot().state).toBe("closed");
  });

  it("enforces circuit breaker open/half-open/closed recovery lifecycle and fails fast while open", async () => {
    let nowMs = Date.parse("2027-01-02T18:00:00.000Z");
    const store = new InMemoryFreshnessSuppressionAuditStore();
    const guard = new FreshnessSlaRecoveryGuard(
      store,
      {
        ...DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG,
        maxRetries: 2,
        retryBaseMs: 10,
        retryMaxMs: 40,
        circuitFailureThreshold: 2,
        circuitCooldownMs: 30_000,
      },
      {
        now: () => new Date(nowMs),
        sleep: async () => undefined,
      },
    );

    // Exhaust retries twice to trip circuit open
    store.injectTransientFailures(10);
    await expect(
      guard.evaluateAndPersist(sampleDigest({ idempotencyKey: "cb-fail-1", articles: [sampleDigest().articles[0]] })),
    ).rejects.toMatchObject({ code: "RECOVERY_EXHAUSTED", statusCode: 503 });
    expect(guard.getCircuitSnapshot()).toMatchObject({ state: "closed", consecutiveFailures: 1 });

    await expect(
      guard.evaluateAndPersist(sampleDigest({ idempotencyKey: "cb-fail-2", articles: [sampleDigest().articles[0]] })),
    ).rejects.toMatchObject({ code: "RECOVERY_EXHAUSTED", statusCode: 503 });
    expect(guard.getCircuitSnapshot()).toMatchObject({ state: "open", consecutiveFailures: 2 });

    // While open before cooldown elapses, fail fast with CIRCUIT_OPEN
    await expect(
      guard.evaluateAndPersist(sampleDigest({ idempotencyKey: "cb-blocked", articles: [sampleDigest().articles[0]] })),
    ).rejects.toMatchObject({ code: "CIRCUIT_OPEN", statusCode: 503, retryable: true });

    // After cooldown elapses, failed half-open probe re-opens circuit
    nowMs += 31_000;
    await expect(
      guard.evaluateAndPersist(sampleDigest({ idempotencyKey: "cb-half-open-fail", articles: [sampleDigest().articles[0]] })),
    ).rejects.toMatchObject({ code: "RECOVERY_EXHAUSTED" });
    expect(guard.getCircuitSnapshot().state).toBe("open");

    // Clear injected failures, advance past cooldown, healthy half-open probe closes circuit
    store.clearInjectedFailures();
    nowMs += 31_000;
    const recovered = await guard.evaluateAndPersist(
      sampleDigest({ idempotencyKey: "cb-half-open-ok", articles: [sampleDigest().articles[0]] }),
    );
    expect(recovered.recovery.circuitStateBefore).toBe("half_open");
    expect(recovered.recovery.circuitStateAfter).toBe("closed");
    expect(guard.getCircuitSnapshot()).toMatchObject({ state: "closed", consecutiveFailures: 0 });
  });

  it("handles idempotent replay after restart and rejects conflicting payloads for the same idempotency key", async () => {
    const store = new InMemoryFreshnessSuppressionAuditStore();
    const guard1 = new FreshnessSlaRecoveryGuard(store, DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG, {
      now: () => new Date("2027-01-02T18:00:00.000Z"),
      sleep: async () => undefined,
    });
    const req = sampleDigest({ idempotencyKey: "idem-replay-1", articles: [sampleDigest().articles[0], sampleDigest().articles[1]] });

    const first = await guard1.evaluateAndPersist(req);
    expect(first.deduplicated).toBe(false);

    const guard2 = new FreshnessSlaRecoveryGuard(store, DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG, {
      now: () => new Date("2027-01-02T18:05:00.000Z"),
      sleep: async () => undefined,
    });
    const second = await guard2.evaluateAndPersist(req);
    expect(second.deduplicated).toBe(true);
    expect(second.requestFingerprint).toBe(first.requestFingerprint);
    expect(store.listAuditRecords()).toHaveLength(1);

    // Same idempotency key with different articles must fail closed with IDEMPOTENCY_CONFLICT
    await expect(
      guard2.evaluateAndPersist({
        ...req,
        articles: [sampleDigest().articles[0]],
      }),
    ).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
      statusCode: 409,
      retryable: false,
    });
  });

  it("does not retry non-retryable downstream persistence errors and executes rollback compensation cleanly", async () => {
    const rollbackSpy = vi.fn(async () => undefined);
    const saveSpy = vi.fn(async () => {
      throw new FreshnessSlaRecoveryError("STORAGE_CONSTRAINT_VIOLATION", 500, "Schema constraint failed", false);
    });
    const customStore: FreshnessSuppressionAuditStorePort = {
      findByIdempotencyKey: vi.fn(async () => null),
      saveAuditRecord: saveSpy,
      rollback: rollbackSpy,
    };
    const guard = new FreshnessSlaRecoveryGuard(customStore, DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG, {
      sleep: async () => undefined,
    });

    await expect(
      guard.evaluateAndPersist(sampleDigest({ articles: [sampleDigest().articles[0]] })),
    ).rejects.toMatchObject({
      code: "STORAGE_CONSTRAINT_VIOLATION",
      retryable: false,
    });
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(rollbackSpy).toHaveBeenCalledTimes(1);
  });

  it("pins patched glob (>= 15.0.14), minimatch (>= 11.0.33), and ws (>= 8.23.4) overrides in nodejs/package.json and lockfile", () => {
    const parseSemver = (raw: string): [number, number, number] => {
      const match = String(raw || "").match(/(\d+)\.(\d+)\.(\d+)/);
      expect(match, `expected semver in "${raw}"`).toBeTruthy();
      return [Number(match![1]), Number(match![2]), Number(match![3])];
    };
    const isAtLeast = (actual: string, minimum: [number, number, number]): boolean => {
      const [a, b, c] = parseSemver(actual);
      if (a !== minimum[0]) return a > minimum[0];
      if (b !== minimum[1]) return b > minimum[1];
      return c >= minimum[2];
    };

    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf-8")) as {
      overrides?: Record<string, string>;
    };
    const lock = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package-lock.json"), "utf-8")) as {
      packages?: Record<string, { version?: string }>;
    };

    expect(isAtLeast(pkg.overrides?.glob ?? "", [15, 0, 14])).toBe(true);
    expect(isAtLeast(pkg.overrides?.minimatch ?? "", [11, 0, 33])).toBe(true);
    expect(isAtLeast(pkg.overrides?.ws ?? "", [8, 23, 4])).toBe(true);

    expect(isAtLeast(lock.packages?.["node_modules/glob"]?.version ?? "", [15, 0, 14])).toBe(true);
    expect(isAtLeast(lock.packages?.["node_modules/minimatch"]?.version ?? "", [11, 0, 33])).toBe(true);
    expect(isAtLeast(lock.packages?.["node_modules/ws"]?.version ?? "", [8, 23, 4])).toBe(true);
  });
});
