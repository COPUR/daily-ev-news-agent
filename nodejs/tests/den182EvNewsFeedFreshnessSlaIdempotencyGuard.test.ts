import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EvNewsFeedFreshnessSlaIdempotencyGuardService,
  FRESHNESS_SLA_IDEMPOTENCY_DEFAULTS,
  FeedFreshnessSlaIdempotencyError,
  computeFreshnessDigestPayloadHash,
  createInMemoryFreshnessSlaIdempotencyPorts,
  parseFreshnessSlaIdempotencyConfig,
} from "../src/services/freshnessSlaIdempotencyGuard.js";

describe("DEN-182 EV news feed freshness SLA check & stale-article suppression: idempotency", () => {
  it("parses Twelve-Factor SLA and idempotency config safely without blank-env zero coercion", () => {
    expect(parseFreshnessSlaIdempotencyConfig({}, {})).toEqual({
      freshnessWindowHours: FRESHNESS_SLA_IDEMPOTENCY_DEFAULTS.freshnessWindowHours,
      maxFutureSkewMinutes: FRESHNESS_SLA_IDEMPOTENCY_DEFAULTS.maxFutureSkewMinutes,
      idempotencyTtlSeconds: FRESHNESS_SLA_IDEMPOTENCY_DEFAULTS.idempotencyTtlSeconds,
    });
    expect(
      parseFreshnessSlaIdempotencyConfig(
        {},
        {
          DEN_FEED_FRESHNESS_SLA_HOURS: "   ",
          DEN_FEED_MAX_FUTURE_SKEW_MINUTES: "",
          DEN_FEED_FRESHNESS_IDEMPOTENCY_TTL_SECONDS: " ",
        },
      ),
    ).toEqual({
      freshnessWindowHours: 24,
      maxFutureSkewMinutes: 15,
      idempotencyTtlSeconds: 86400,
    });
    expect(
      parseFreshnessSlaIdempotencyConfig(
        {},
        {
          DEN_FEED_FRESHNESS_SLA_HOURS: "48",
          DEN_FEED_MAX_FUTURE_SKEW_MINUTES: "0",
          DEN_FEED_FRESHNESS_IDEMPOTENCY_TTL_SECONDS: "1800",
        },
      ),
    ).toEqual({
      freshnessWindowHours: 48,
      maxFutureSkewMinutes: 0,
      idempotencyTtlSeconds: 1800,
    });

    const a1 = [{ articleId: "a1", title: "T", sourceUrl: "https://electrek.co/1", publishedAt: "2026-12-30T08:00:00.000Z" }];
    const a2 = [{ articleId: "a2", title: "T", sourceUrl: "https://electrek.co/2", publishedAt: "2026-12-30T08:00:00.000Z" }];
    expect(computeFreshnessDigestPayloadHash("d1", a1)).toBe(computeFreshnessDigestPayloadHash("d1", a1));
    expect(computeFreshnessDigestPayloadHash("d1", a1)).not.toBe(computeFreshnessDigestPayloadHash("d1", a2));
  });

  it("replays identical fresh digest requests idempotently, rejects conflicting payload reuse, and purges expired keys", async () => {
    const ports = createInMemoryFreshnessSlaIdempotencyPorts();
    let nowMs = Date.parse("2026-12-30T10:00:00.000Z");
    const service = new EvNewsFeedFreshnessSlaIdempotencyGuardService(ports.store, ports.outbox, {
      freshnessWindowHours: 24,
      maxFutureSkewMinutes: 15,
      idempotencyTtlSeconds: 300,
      now: () => new Date(nowMs),
    });

    const req = {
      idempotencyKey: "  Fresh-Idem-001  ",
      digestId: "den182-digest-1",
      articles: [
        {
          articleId: " a1 ",
          title: "EV Battery Plant",
          sourceUrl: "https://electrek.co/2026/12/30/plant",
          publishedAt: "2026-12-30T06:00:00.000Z",
        },
        {
          articleId: "a2",
          title: "Charging Hub",
          sourceUrl: "https://insideevs.com/news/hub",
          publishedAt: "2026-12-30T09:45:00.000Z",
        },
      ],
    };

    const first = await service.validateAndSelectFreshDigestIdempotently(req);
    expect(first.replayed).toBe(false);
    expect(first.selectedCount).toBe(2);
    expect(first.selectedArticleIds).toEqual(["a1", "a2"]);
    expect(await ports.store.listSelectedArticles()).toHaveLength(2);
    expect(ports.outboxEvents().filter((e) => e.type === "den.news.freshness_sla.verified.v1")).toHaveLength(1);

    // Replay within TTL with different key casing -> replayed=true, zero duplicate persistence/outbox
    nowMs += 60_000;
    const replay = await service.validateAndSelectFreshDigestIdempotently({
      ...req,
      idempotencyKey: "fresh-idem-001",
    });
    expect(replay.replayed).toBe(true);
    expect(replay.payloadHash).toBe(first.payloadHash);
    expect(replay.selectedArticleIds).toEqual(["a1", "a2"]);
    expect(await ports.store.listSelectedArticles()).toHaveLength(2);
    expect(ports.outboxEvents().filter((e) => e.type === "den.news.freshness_sla.verified.v1")).toHaveLength(1);

    // Conflicting payload on same active key -> IDEMPOTENCY_KEY_CONFLICT fail-closed
    await expect(
      service.validateAndSelectFreshDigestIdempotently({
        idempotencyKey: "fresh-idem-001",
        digestId: "den182-digest-1",
        articles: [
          {
            articleId: "a3",
            title: "Different",
            sourceUrl: "https://electrek.co/2026/12/30/diff",
            publishedAt: "2026-12-30T09:50:00.000Z",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });
    expect(await ports.store.listSelectedArticles()).toHaveLength(2);

    // After TTL expiry, key is purged and new fresh request commits cleanly
    nowMs += 300_000;
    const afterExpiry = await service.validateAndSelectFreshDigestIdempotently({
      idempotencyKey: "fresh-idem-001",
      digestId: "den182-digest-2",
      articles: [
        {
          articleId: "a4",
          title: "Fresh After Expiry",
          sourceUrl: "https://electrek.co/2026/12/30/a4",
          publishedAt: "2026-12-30T10:02:00.000Z",
        },
      ],
    });
    expect(afterExpiry.replayed).toBe(false);
    expect(await ports.store.listSelectedArticles()).toHaveLength(3);
  });

  it("fails closed on missing key, empty digest, blank articleId, stale/missing/invalid/future timestamps with telemetry and zero corruption", async () => {
    const ports = createInMemoryFreshnessSlaIdempotencyPorts();
    const service = new EvNewsFeedFreshnessSlaIdempotencyGuardService(ports.store, ports.outbox, {
      freshnessWindowHours: 24,
      maxFutureSkewMinutes: 15,
      now: () => new Date("2026-12-30T10:00:00.000Z"),
    });

    await expect(
      service.validateAndSelectFreshDigestIdempotently({
        idempotencyKey: "   ",
        digestId: "d1",
        articles: [{ articleId: "a1", title: "T", sourceUrl: "https://electrek.co/1", publishedAt: "2026-12-30T09:00:00.000Z" }],
      }),
    ).rejects.toMatchObject({ code: "MISSING_IDEMPOTENCY_KEY" });

    await expect(
      service.validateAndSelectFreshDigestIdempotently({
        idempotencyKey: "k-empty",
        digestId: "d-empty",
        articles: [],
      }),
    ).rejects.toMatchObject({ code: "EMPTY_DIGEST" });

    await expect(
      service.validateAndSelectFreshDigestIdempotently({
        idempotencyKey: "k-blank-id",
        digestId: "d-blank-id",
        articles: [{ articleId: " ", title: "No ID", sourceUrl: "https://electrek.co/1", publishedAt: "2026-12-30T09:00:00.000Z" }],
      }),
    ).rejects.toMatchObject({ code: "MISSING_ARTICLE_ID" });

    await expect(
      service.validateAndSelectFreshDigestIdempotently({
        idempotencyKey: "k-stale",
        digestId: "d-stale",
        articles: [
          { articleId: "ok-1", title: "Fresh", sourceUrl: "https://electrek.co/ok", publishedAt: "2026-12-30T09:00:00.000Z" },
          { articleId: "old-1", title: "Old", sourceUrl: "https://electrek.co/old", publishedAt: "2026-12-28T09:00:00.000Z" },
        ],
      }),
    ).rejects.toMatchObject({ code: "STALE_ARTICLE" });

    await expect(
      service.validateAndSelectFreshDigestIdempotently({
        idempotencyKey: "k-missing-ts",
        digestId: "d-missing-ts",
        articles: [{ articleId: "m1", title: "Missing", sourceUrl: "https://electrek.co/m" }],
      }),
    ).rejects.toMatchObject({ code: "MISSING_TIMESTAMP" });

    await expect(
      service.validateAndSelectFreshDigestIdempotently({
        idempotencyKey: "k-invalid-ts",
        digestId: "d-invalid-ts",
        articles: [{ articleId: "i1", title: "Invalid", sourceUrl: "https://electrek.co/i", publishedAt: "not-a-date" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_TIMESTAMP" });

    await expect(
      service.validateAndSelectFreshDigestIdempotently({
        idempotencyKey: "k-future-ts",
        digestId: "d-future-ts",
        articles: [{ articleId: "f1", title: "Future", sourceUrl: "https://electrek.co/f", publishedAt: "2026-12-30T12:00:00.000Z" }],
      }),
    ).rejects.toBeInstanceOf(FeedFreshnessSlaIdempotencyError);

    expect(await ports.store.listSelectedArticles()).toHaveLength(0);
    expect((await ports.store.listSuppressionTelemetry()).map((t) => t.reason)).toEqual([
      "MISSING_ARTICLE_ID",
      "STALE_ARTICLE",
      "MISSING_TIMESTAMP",
      "INVALID_TIMESTAMP",
      "FUTURE_TIMESTAMP",
    ]);
  });

  it("supports idempotent non-blocking pipeline filtering with defensive cloning and conflict rejection", async () => {
    const ports = createInMemoryFreshnessSlaIdempotencyPorts();
    const service = new EvNewsFeedFreshnessSlaIdempotencyGuardService(ports.store, ports.outbox, {
      freshnessWindowHours: 12,
      now: () => new Date("2026-12-30T10:00:00.000Z"),
    });

    await expect(service.filterFreshArticlesIdempotently(" ", "d1", [])).rejects.toMatchObject({
      code: "MISSING_IDEMPOTENCY_KEY",
    });
    await expect(service.filterFreshArticlesIdempotently("k1", " ", [])).rejects.toMatchObject({
      code: "EMPTY_DIGEST",
    });

    const freshCandidate = {
      articleId: "f1",
      title: "Recent",
      sourceUrl: "https://electrek.co/1",
      publishedAt: "2026-12-30T04:00:00.000Z",
    };
    const articles = [
      freshCandidate,
      { articleId: "s1", title: "Stale", sourceUrl: "https://electrek.co/2", publishedAt: "2026-12-29T10:00:00.000Z" },
    ];
    const first = await service.filterFreshArticlesIdempotently("filter-idem-1", "den182-filter", articles);
    expect(first.replayed).toBe(false);
    expect(first.fresh.map((a) => a.articleId)).toEqual(["f1"]);
    expect(first.suppressed).toHaveLength(1);
    expect(first.suppressed[0].reason).toBe("STALE_ARTICLE");

    // Replaying exact filter request does not duplicate suppression telemetry
    const replayed = await service.filterFreshArticlesIdempotently("FILTER-IDEM-1", "den182-filter", articles);
    expect(replayed.replayed).toBe(true);
    expect(replayed.fresh.map((a) => a.articleId)).toEqual(["f1"]);
    expect(await ports.store.listSuppressionTelemetry()).toHaveLength(1);

    // Defensive cloning check
    freshCandidate.title = "Mutated";
    expect(first.fresh[0].title).toBe("Recent");
  });

  it("documents DEN_FEED_FRESHNESS_SLA_HOURS, DEN_FEED_MAX_FUTURE_SKEW_MINUTES, and DEN_FEED_FRESHNESS_IDEMPOTENCY_TTL_SECONDS in nodejs/.env.example (12-Factor Factor III)", () => {
    const envExamplePath = path.resolve(process.cwd(), ".env.example");
    const envExample = fs.readFileSync(envExamplePath, "utf8");
    expect(envExample).toMatch(/^DEN_FEED_FRESHNESS_SLA_HOURS=24$/m);
    expect(envExample).toMatch(/^DEN_FEED_MAX_FUTURE_SKEW_MINUTES=15$/m);
    expect(envExample).toMatch(/^DEN_FEED_FRESHNESS_IDEMPOTENCY_TTL_SECONDS=86400$/m);
  });
});
