import { describe, expect, it } from "vitest";
import {
  EvNewsSourceDedupConcurrencyGuardService,
  SOURCE_DEDUP_CONCURRENCY_DEFAULTS,
  SourceDedupConcurrencyError,
  canonicalizeConcurrencySourceUrl,
  createInMemorySourceDedupConcurrencyPorts,
  loadSourceDedupConcurrencyConfigFromEnv,
  type SourceDedupConcurrencyStorePort,
} from "../src/services/dedupEngine/sourceDedupConcurrencyGuard.js";

function buildService(options?: {
  simulatedWriteDelayMs?: number;
  maxInFlight?: number;
  lockTimeoutMs?: number;
  allowHttp?: boolean;
  verifiedDomains?: string[];
  maxCitations?: number;
  maxTitleLength?: number;
  maxUrlLength?: number;
  maxOutboxEvents?: number;
}) {
  const ports = createInMemorySourceDedupConcurrencyPorts({
    simulatedWriteDelayMs: options?.simulatedWriteDelayMs ?? 0,
    maxOutboxEvents: options?.maxOutboxEvents,
  });
  let tick = 0;
  const service = new EvNewsSourceDedupConcurrencyGuardService(ports.store, ports.outbox, {
    verifiedDomains: options?.verifiedDomains ?? [
      "electrek.co",
      "insideevs.com",
      "cleantechnica.com",
    ],
    allowHttp: options?.allowHttp ?? false,
    maxInFlight: options?.maxInFlight ?? 8,
    lockTimeoutMs: options?.lockTimeoutMs ?? 250,
    maxCitations: options?.maxCitations ?? 12,
    maxTitleLength: options?.maxTitleLength ?? 240,
    maxUrlLength: options?.maxUrlLength ?? 2048,
    now: () => new Date(Date.parse("2026-12-30T18:00:00.000Z") + tick++ * 1000),
  });
  return { ports, service };
}

describe("DEN-197 EV news source deduplication and guardrail citation check: concurrency", () => {
  it("loads Twelve-Factor concurrency configuration from env with fail-closed defaults", () => {
    const defaults = loadSourceDedupConcurrencyConfigFromEnv({});
    expect(defaults.verifiedDomains).toEqual([...SOURCE_DEDUP_CONCURRENCY_DEFAULTS.verifiedDomains]);
    expect(defaults.allowHttp).toBe(false);
    expect(defaults.maxInFlight).toBe(SOURCE_DEDUP_CONCURRENCY_DEFAULTS.maxInFlight);
    expect(defaults.lockTimeoutMs).toBe(SOURCE_DEDUP_CONCURRENCY_DEFAULTS.lockTimeoutMs);
    expect(defaults.maxCitations).toBe(SOURCE_DEDUP_CONCURRENCY_DEFAULTS.maxCitations);

    const custom = loadSourceDedupConcurrencyConfigFromEnv({
      DEN_DEDUP_CONCURRENCY_VERIFIED_DOMAINS_CSV: " Electrek.Co, insideevs.com , , ",
      DEN_DEDUP_CONCURRENCY_ALLOW_HTTP: "true",
      DEN_DEDUP_CONCURRENCY_MAX_IN_FLIGHT: "16",
      DEN_DEDUP_CONCURRENCY_LOCK_TIMEOUT_MS: "500",
      DEN_DEDUP_CONCURRENCY_MAX_CITATIONS: "6",
    });
    expect(custom.verifiedDomains).toEqual(["electrek.co", "insideevs.com"]);
    expect(custom.allowHttp).toBe(true);
    expect(custom.maxInFlight).toBe(16);
    expect(custom.lockTimeoutMs).toBe(500);
    expect(custom.maxCitations).toBe(6);

    const invalidFallback = loadSourceDedupConcurrencyConfigFromEnv({
      DEN_DEDUP_CONCURRENCY_MAX_IN_FLIGHT: "-5",
      DEN_DEDUP_CONCURRENCY_LOCK_TIMEOUT_MS: "not-a-number",
      DEN_DEDUP_CONCURRENCY_MAX_CITATIONS: "0",
    });
    expect(invalidFallback.maxInFlight).toBe(SOURCE_DEDUP_CONCURRENCY_DEFAULTS.maxInFlight);
    expect(invalidFallback.lockTimeoutMs).toBe(SOURCE_DEDUP_CONCURRENCY_DEFAULTS.lockTimeoutMs);
    expect(invalidFallback.maxCitations).toBe(SOURCE_DEDUP_CONCURRENCY_DEFAULTS.maxCitations);
  });

  it("canonicalizes URLs deterministically by stripping tracking parameters, sorting query keys, and enforcing HTTPS", () => {
    const canonical = canonicalizeConcurrencySourceUrl(
      "https://ELECTREK.CO/2026/12/30/megawatt-charger/?utm_source=rss&z=9&fbclid=abc&a=1#frag",
      { allowHttp: false, maxUrlLength: 2048 },
    );
    expect(canonical).toBe("https://electrek.co/2026/12/30/megawatt-charger?a=1&z=9");

    const httpAllowed = canonicalizeConcurrencySourceUrl("http://electrek.co/", {
      allowHttp: true,
      maxUrlLength: 2048,
    });
    expect(httpAllowed).toBe("http://electrek.co/");

    expect(() =>
      canonicalizeConcurrencySourceUrl("http://electrek.co/story", {
        allowHttp: false,
        maxUrlLength: 2048,
      }),
    ).toThrow(SourceDedupConcurrencyError);

    const embeddedCredsUrl = ["https://cred-user:cred-secret", "electrek.co/story"].join("@");
    expect(() =>
      canonicalizeConcurrencySourceUrl(embeddedCredsUrl, {
        allowHttp: false,
        maxUrlLength: 2048,
      }),
    ).toThrow(SourceDedupConcurrencyError);
  });

  it("admits a valid submission atomically with version tracking, audit record, and CloudEvents outbox", async () => {
    const { ports, service } = buildService();
    const res = await service.admitSubmission({
      articleId: "den-197-art-1",
      idempotencyKey: "idem-art-1",
      title: "European EV Fast-Charging Network Reaches 100k Stalls",
      sourceUrl: "https://www.electrek.co/2026/12/30/eu-fast-charging/?utm_medium=feed&b=2&a=1",
      citations: [
        "https://insideevs.com/news/eu-fast-charging-report/",
        "https://insideevs.com/news/eu-fast-charging-report/?utm_source=dup",
      ],
      actorRole: "ingestion-worker",
    });

    expect(res.canonicalUrl).toBe("https://www.electrek.co/2026/12/30/eu-fast-charging?a=1&b=2");
    expect(res.verifiedCitationCount).toBe(1);
    expect(res.concurrencyVersion).toBe(1);
    expect(res.idempotentReplay).toBe(false);
    expect(res.canonicalFingerprint).toMatch(/^[a-f0-9]{64}$/);

    const admitted = await ports.store.listAdmittedSources();
    expect(admitted).toHaveLength(1);
    const audits = await ports.store.listAuditRecords();
    expect(audits).toHaveLength(1);
    expect(audits[0].outcome).toBe("ACCEPTED");
    expect(audits[0].sequence).toBe(1);
    expect(ports.outboxEvents()).toHaveLength(1);
    expect(ports.outboxEvents()[0].type).toBe("den.news.source.concurrency_admitted.v1");
  });

  it("guarantees single-winner admission when 8 workers race on the same canonical URL", async () => {
    const { ports, service } = buildService({ simulatedWriteDelayMs: 15, maxInFlight: 16 });
    const urls = [
      "https://electrek.co/2026/12/30/race-story?a=1&b=2",
      "https://electrek.co/2026/12/30/race-story/?b=2&a=1&utm_source=x",
      "https://ELECTREK.CO/2026/12/30/race-story?fbclid=1&a=1&b=2",
      "https://electrek.co/2026/12/30/race-story/?gclid=2&b=2&a=1#body",
      "https://electrek.co/2026/12/30/race-story?ref=rss&a=1&b=2",
      "https://electrek.co/2026/12/30/race-story/?mc_cid=3&a=1&b=2",
      "https://electrek.co/2026/12/30/race-story?mc_eid=4&b=2&a=1",
      "https://electrek.co/2026/12/30/race-story/?utm_campaign=push&a=1&b=2",
    ];

    const settled = await Promise.allSettled(
      urls.map((sourceUrl, idx) =>
        service.admitSubmission({
          articleId: `race-art-${idx}`,
          idempotencyKey: `race-idem-${idx}`,
          title: `Concurrent EV News Story ${idx}`,
          sourceUrl,
          citations: ["https://insideevs.com/news/race-story-ref"],
          actorRole: `worker-${idx}`,
        }),
      ),
    );

    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(7);

    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(SourceDedupConcurrencyError);
      expect(["CONCURRENT_DUPLICATE_SOURCE_URL", "DUPLICATE_SOURCE_URL"]).toContain(r.reason.code);
    }

    expect(await ports.store.listAdmittedSources()).toHaveLength(1);
    expect(await ports.store.listQuarantinedRecords()).toHaveLength(7);
    expect(ports.store.getVersion()).toBe(1);
  });

  it("coalesces concurrent identical idempotencyKey replays and rejects conflicting idempotencyKey payloads", async () => {
    const { ports, service } = buildService({ simulatedWriteDelayMs: 15 });
    const payload = {
      articleId: "idem-art-1",
      idempotencyKey: "shared-idem-key-1",
      title: "Battery Swap Station Rollout In Nordic Corridor",
      sourceUrl: "https://electrek.co/2026/12/30/nordic-swap",
      citations: ["https://insideevs.com/news/nordic-swap-ref"],
      actorRole: "ingestion-worker",
    };

    const [first, second] = await Promise.all([
      service.admitSubmission(payload),
      service.admitSubmission({ ...payload, sourceUrl: "https://electrek.co/2026/12/30/nordic-swap/?utm_source=retry" }),
    ]);

    expect(first.canonicalUrl).toBe(second.canonicalUrl);
    expect(first.canonicalFingerprint).toBe(second.canonicalFingerprint);
    expect([first.idempotentReplay, second.idempotentReplay].sort()).toEqual([false, true]);
    expect(await ports.store.listAdmittedSources()).toHaveLength(1);

    // Sequential replay with same key & same canonical payload returns idempotent replay
    const third = await service.admitSubmission(payload);
    expect(third.idempotentReplay).toBe(true);
    expect(await ports.store.listAdmittedSources()).toHaveLength(1);

    // Reuse of same idempotencyKey with a DIFFERENT canonical URL fails closed
    await expect(
      service.admitSubmission({
        ...payload,
        articleId: "idem-art-conflict",
        sourceUrl: "https://electrek.co/2026/12/30/different-story",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });
    expect(await ports.store.listAdmittedSources()).toHaveLength(1);
  });

  it("enforces bulkhead maxInFlight limit and fails closed without mutating state", async () => {
    const { ports, service } = buildService({ simulatedWriteDelayMs: 40, maxInFlight: 2 });

    const settled = await Promise.allSettled([
      service.admitSubmission({
        articleId: "bulk-1",
        title: "Bulkhead Story 1",
        sourceUrl: "https://electrek.co/2026/12/30/bulk-1",
        citations: ["https://insideevs.com/news/bulk-1"],
        actorRole: "worker-1",
      }),
      service.admitSubmission({
        articleId: "bulk-2",
        title: "Bulkhead Story 2",
        sourceUrl: "https://electrek.co/2026/12/30/bulk-2",
        citations: ["https://insideevs.com/news/bulk-2"],
        actorRole: "worker-2",
      }),
      service.admitSubmission({
        articleId: "bulk-3",
        title: "Bulkhead Story 3",
        sourceUrl: "https://electrek.co/2026/12/30/bulk-3",
        citations: ["https://insideevs.com/news/bulk-3"],
        actorRole: "worker-3",
      }),
    ]);

    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected");
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(SourceDedupConcurrencyError);
    expect(rejected[0].reason.code).toBe("CONCURRENCY_LIMIT_EXCEEDED");
    expect(await ports.store.listAdmittedSources()).toHaveLength(2);
  });

  it("fails closed with LOCK_ACQUISITION_TIMEOUT when a canonical URL lock is held beyond lockTimeoutMs", async () => {
    const { ports, service } = buildService({ simulatedWriteDelayMs: 80, lockTimeoutMs: 15, maxInFlight: 4 });

    const settled = await Promise.allSettled([
      service.admitSubmission({
        articleId: "lock-1",
        title: "Slow Lock Holder Story",
        sourceUrl: "https://electrek.co/2026/12/30/slow-lock-story",
        citations: ["https://insideevs.com/news/slow-lock"],
        actorRole: "worker-1",
      }),
      service.admitSubmission({
        articleId: "lock-2",
        title: "Timed Out Waiter Story",
        sourceUrl: "https://electrek.co/2026/12/30/slow-lock-story/?utm_source=waiter",
        citations: ["https://insideevs.com/news/slow-lock"],
        actorRole: "worker-2",
      }),
    ]);

    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(SourceDedupConcurrencyError);
    expect(rejected[0].reason.code).toBe("LOCK_ACQUISITION_TIMEOUT");
    expect(await ports.store.listAdmittedSources()).toHaveLength(1);
  });

  it("fails closed with CONCURRENT_WRITE_CONFLICT when store-level OCC/CAS rejects a stale write", async () => {
    const { ports } = buildService();
    const conflictStore: SourceDedupConcurrencyStorePort = {
      ...ports.store,
      tryAdmitSource: async () => ({ ok: false, reason: "VERSION_CONFLICT" }),
    };
    const service = new EvNewsSourceDedupConcurrencyGuardService(conflictStore, ports.outbox, {
      verifiedDomains: ["electrek.co", "insideevs.com"],
      allowHttp: false,
    });

    await expect(
      service.admitSubmission({
        articleId: "occ-1",
        title: "Optimistic Concurrency Conflict Story",
        sourceUrl: "https://electrek.co/2026/12/30/occ-conflict",
        citations: ["https://insideevs.com/news/occ-ref"],
        actorRole: "worker-occ",
      }),
    ).rejects.toMatchObject({ code: "CONCURRENT_WRITE_CONFLICT" });

    expect(await ports.store.listAdmittedSources()).toHaveLength(0);
    expect(await ports.store.listQuarantinedRecords()).toHaveLength(1);
  });

  it("processes overlapping batches in opposite URL order without deadlock and rolls back on intra-batch duplicates or invalid items", async () => {
    const { ports, service } = buildService({ simulatedWriteDelayMs: 10, maxInFlight: 8, lockTimeoutMs: 500 });

    // Intra-batch duplicate fails closed atomically with zero admissions
    await expect(
      service.admitBatchAtomically([
        {
          articleId: "intra-1",
          title: "Valid First Item",
          sourceUrl: "https://electrek.co/2026/12/30/intra-dup",
          citations: ["https://insideevs.com/news/intra-1"],
          actorRole: "batch-worker",
        },
        {
          articleId: "intra-2",
          title: "Duplicate Second Item",
          sourceUrl: "https://electrek.co/2026/12/30/intra-dup/?utm_source=dup",
          citations: ["https://insideevs.com/news/intra-1"],
          actorRole: "batch-worker",
        },
      ]),
    ).rejects.toMatchObject({ code: "DUPLICATE_SOURCE_URL" });
    expect(await ports.store.listAdmittedSources()).toHaveLength(0);

    // Opposite-order concurrent batches
    const batch1 = [
      {
        articleId: "b1-a",
        title: "Story Alpha",
        sourceUrl: "https://electrek.co/2026/12/30/alpha",
        citations: ["https://insideevs.com/news/alpha"],
        actorRole: "batch-1",
      },
      {
        articleId: "b1-b",
        title: "Story Beta",
        sourceUrl: "https://cleantechnica.com/2026/12/30/beta",
        citations: ["https://insideevs.com/news/beta"],
        actorRole: "batch-1",
      },
    ];
    const batch2 = [
      {
        articleId: "b2-b",
        title: "Story Beta Mirror",
        sourceUrl: "https://cleantechnica.com/2026/12/30/beta/?utm_source=m",
        citations: ["https://insideevs.com/news/beta"],
        actorRole: "batch-2",
      },
      {
        articleId: "b2-a",
        title: "Story Alpha Mirror",
        sourceUrl: "https://electrek.co/2026/12/30/alpha/?fbclid=m",
        citations: ["https://insideevs.com/news/alpha"],
        actorRole: "batch-2",
      },
    ];

    const settled = await Promise.allSettled([
      service.admitBatchAtomically(batch1),
      service.admitBatchAtomically(batch2),
    ]);
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
    expect(settled.filter((s) => s.status === "rejected")).toHaveLength(1);
    expect(await ports.store.listAdmittedSources()).toHaveLength(2);
  });

  it("rejects malformed payloads, unsafe markup, unverified domains, and invalid citations fail-closed", async () => {
    const { ports, service } = buildService();

    await expect(service.admitSubmission(null)).rejects.toMatchObject({ code: "MALFORMED_PAYLOAD" });
    await expect(service.admitBatchAtomically([])).rejects.toMatchObject({ code: "MALFORMED_PAYLOAD" });

    const protoPolluted = JSON.parse('{"__proto__":{"polluted":true},"articleId":"x"}');
    await expect(service.admitSubmission(protoPolluted)).rejects.toMatchObject({
      code: "MALFORMED_PAYLOAD",
    });

    await expect(
      service.admitSubmission({
        articleId: "bad id with spaces!",
        title: "Valid Title",
        sourceUrl: "https://electrek.co/2026/12/30/a",
        citations: ["https://insideevs.com/news/a"],
        actorRole: "worker",
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARTICLE_ID" });

    await expect(
      service.admitSubmission({
        articleId: "xss-1",
        title: "<script>alert(1)</script> EV News",
        sourceUrl: "https://electrek.co/2026/12/30/b",
        citations: ["https://insideevs.com/news/b"],
        actorRole: "worker",
      }),
    ).rejects.toMatchObject({ code: "INVALID_TITLE" });

    await expect(
      service.admitSubmission({
        articleId: "unverified-src",
        title: "EV News From Unknown Domain",
        sourceUrl: "https://untrusted.example/2026/12/30/c",
        citations: ["https://insideevs.com/news/c"],
        actorRole: "worker",
      }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_SOURCE_DOMAIN" });

    await expect(
      service.admitSubmission({
        articleId: "no-citations",
        title: "EV News Without Citations",
        sourceUrl: "https://electrek.co/2026/12/30/d",
        citations: [],
        actorRole: "worker",
      }),
    ).rejects.toMatchObject({ code: "INVALID_CITATIONS" });

    await expect(
      service.admitSubmission({
        articleId: "bad-citation-domain",
        title: "EV News With Unverified Citation",
        sourceUrl: "https://electrek.co/2026/12/30/e",
        citations: ["https://random-blog.example/post"],
        actorRole: "worker",
      }),
    ).rejects.toMatchObject({ code: "UNVERIFIED_CITATION_DOMAIN" });

    expect(await ports.store.listAdmittedSources()).toHaveLength(0);
    expect(service.getMetrics().inFlightCount).toBe(0);
    expect(service.getMetrics().activeLockCount).toBe(0);
  });

  it("handles edge cases for batch validation, lock timeouts, bulkhead limits, outbox ring bounds, and URL parsing", async () => {
    // URL edge cases: non-string, empty, unparseable, invalid hostname, port preservation, duplicate query keys
    expect(() =>
      canonicalizeConcurrencySourceUrl(123, { allowHttp: false, maxUrlLength: 2048 }),
    ).toThrow(SourceDedupConcurrencyError);
    expect(() =>
      canonicalizeConcurrencySourceUrl("   ", { allowHttp: false, maxUrlLength: 2048 }),
    ).toThrow(SourceDedupConcurrencyError);
    expect(() =>
      canonicalizeConcurrencySourceUrl("not-a-valid-url", { allowHttp: false, maxUrlLength: 2048 }),
    ).toThrow(SourceDedupConcurrencyError);
    expect(() =>
      canonicalizeConcurrencySourceUrl("https://localhost/story", { allowHttp: false, maxUrlLength: 2048 }),
    ).toThrow(SourceDedupConcurrencyError);
    expect(
      canonicalizeConcurrencySourceUrl("https://electrek.co:8443/path//sub/?k=2&k=1", {
        allowHttp: false,
        maxUrlLength: 2048,
      }),
    ).toBe("https://electrek.co:8443/path/sub?k=1&k=2");

    // Invalid idempotencyKey, invalid sourceUrl, invalid citation URL, and outbox ring eviction
    const { ports, service } = buildService({ maxOutboxEvents: 2, simulatedWriteDelayMs: 0 });
    await expect(
      service.admitSubmission({
        articleId: "bad-idem-1",
        idempotencyKey: "bad key!",
        title: "Valid Title",
        sourceUrl: "https://electrek.co/2026/12/30/idem",
        citations: ["https://insideevs.com/news/idem"],
        actorRole: "worker",
      }),
    ).rejects.toMatchObject({ code: "MALFORMED_PAYLOAD" });

    await expect(
      service.admitSubmission({
        articleId: "bad-url-1",
        title: "Valid Title",
        sourceUrl: "ftp://electrek.co/2026/12/30/bad",
        citations: ["https://insideevs.com/news/bad"],
        actorRole: "worker",
      }),
    ).rejects.toMatchObject({ code: "INVALID_SOURCE_URL" });

    await expect(
      service.admitSubmission({
        articleId: "bad-cit-1",
        title: "Valid Title",
        sourceUrl: "https://electrek.co/2026/12/30/cit",
        citations: ["not-a-url"],
        actorRole: "worker",
      }),
    ).rejects.toMatchObject({ code: "INVALID_CITATIONS" });

    // Outbox bounded to maxOutboxEvents=2 even after 3 quarantine events
    expect(ports.outboxEvents()).toHaveLength(2);

    // Batch edge cases: invalid item, intra-batch duplicate idempotencyKey, already-admitted idempotencyKey
    await expect(
      service.admitBatchAtomically([
        {
          articleId: "batch-invalid-1",
          title: "",
          sourceUrl: "https://electrek.co/2026/12/30/bi1",
          citations: ["https://insideevs.com/news/bi1"],
          actorRole: "batch-worker",
        },
      ]),
    ).rejects.toMatchObject({ code: "INVALID_TITLE" });

    await expect(
      service.admitBatchAtomically([
        {
          articleId: "batch-idem-1",
          idempotencyKey: "dup-batch-idem",
          title: "Item One",
          sourceUrl: "https://electrek.co/2026/12/30/bi-a",
          citations: ["https://insideevs.com/news/bi-a"],
          actorRole: "batch-worker",
        },
        {
          articleId: "batch-idem-2",
          idempotencyKey: "dup-batch-idem",
          title: "Item Two",
          sourceUrl: "https://electrek.co/2026/12/30/bi-b",
          citations: ["https://insideevs.com/news/bi-b"],
          actorRole: "batch-worker",
        },
      ]),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });

    // Admit one item, then submit a batch reusing its idempotencyKey with a new URL
    await service.admitSubmission({
      articleId: "seed-idem-art",
      idempotencyKey: "used-idem-key",
      title: "Seeded Item",
      sourceUrl: "https://electrek.co/2026/12/30/seeded-idem",
      citations: ["https://insideevs.com/news/seeded-idem"],
      actorRole: "worker",
    });
    await expect(
      service.admitBatchAtomically([
        {
          articleId: "batch-idem-reuse",
          idempotencyKey: "used-idem-key",
          title: "Reused Key In Batch",
          sourceUrl: "https://electrek.co/2026/12/30/new-url-idem",
          citations: ["https://insideevs.com/news/new-url-idem"],
          actorRole: "batch-worker",
        },
      ]),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });

    // Batch bulkhead limit & batch lock timeout
    const { service: slowService } = buildService({
      simulatedWriteDelayMs: 60,
      maxInFlight: 2,
      lockTimeoutMs: 15,
    });
    const slowSettled = await Promise.allSettled([
      slowService.admitBatchAtomically([
        {
          articleId: "sb-1",
          title: "Slow Batch 1",
          sourceUrl: "https://electrek.co/2026/12/30/sb-shared",
          citations: ["https://insideevs.com/news/sb-1"],
          actorRole: "worker-1",
        },
      ]),
      slowService.admitBatchAtomically([
        {
          articleId: "sb-2",
          title: "Slow Batch 2",
          sourceUrl: "https://electrek.co/2026/12/30/sb-shared",
          citations: ["https://insideevs.com/news/sb-2"],
          actorRole: "worker-2",
        },
      ]),
      slowService.admitBatchAtomically([
        {
          articleId: "sb-3",
          title: "Slow Batch 3",
          sourceUrl: "https://electrek.co/2026/12/30/sb-other",
          citations: ["https://insideevs.com/news/sb-3"],
          actorRole: "worker-3",
        },
      ]),
    ]);
    const slowCodes = slowSettled
      .filter((r): r is PromiseRejectedResult => r.status === "rejected")
      .map((r) => (r.reason as SourceDedupConcurrencyError).code)
      .sort();
    expect(slowCodes).toEqual(["CONCURRENCY_LIMIT_EXCEEDED", "LOCK_ACQUISITION_TIMEOUT"]);
  });
});
