import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EvNewsFeedFreshnessSlaGuardService,
  FeedFreshnessSlaError,
  createInMemoryFreshnessSlaPorts,
  parseFreshnessSlaConfig,
} from "../src/services/freshnessSlaGuard.js";

describe("DEN-137 EV news feed freshness SLA check and stale-article suppression", () => {
  it("parses Twelve-Factor freshness SLA configuration with defaults, blank-env safety, and bounds", () => {
    expect(parseFreshnessSlaConfig({}, {})).toEqual({
      freshnessWindowHours: 24,
      maxFutureSkewMinutes: 15,
    });
    // Blank strings in env must NOT coerce to 0 for maxFutureSkewMinutes
    expect(
      parseFreshnessSlaConfig(
        {},
        { DEN_FEED_FRESHNESS_SLA_HOURS: "  ", DEN_FEED_MAX_FUTURE_SKEW_MINUTES: "" },
      ),
    ).toEqual({
      freshnessWindowHours: 24,
      maxFutureSkewMinutes: 15,
    });
    expect(
      parseFreshnessSlaConfig(
        {},
        { DEN_FEED_FRESHNESS_SLA_HOURS: "48", DEN_FEED_MAX_FUTURE_SKEW_MINUTES: "0" },
      ),
    ).toEqual({
      freshnessWindowHours: 48,
      maxFutureSkewMinutes: 0,
    });
    expect(
      parseFreshnessSlaConfig(
        {},
        { DEN_FEED_FRESHNESS_SLA_HOURS: "48", DEN_FEED_MAX_FUTURE_SKEW_MINUTES: "5" },
      ),
    ).toEqual({
      freshnessWindowHours: 48,
      maxFutureSkewMinutes: 5,
    });
  });

  it("selects fresh verified-timestamp articles atomically and records audit + outbox event", async () => {
    const ports = createInMemoryFreshnessSlaPorts();
    const service = new EvNewsFeedFreshnessSlaGuardService(ports.store, ports.outbox, {
      freshnessWindowHours: 24,
      now: () => new Date("2026-12-30T00:00:00.000Z"),
    });

    const result = await service.validateAndSelectFreshDigest({
      digestId: "den137-digest-1",
      articles: [
        {
          articleId: "a1",
          title: "EV Battery Plant",
          sourceUrl: "https://electrek.co/2026/12/29/plant",
          publishedAt: "2026-12-29T18:00:00.000Z",
        },
        {
          articleId: "a2",
          title: "Charging Hub",
          sourceUrl: "https://insideevs.com/news/hub",
          publishedAt: "2026-12-29T23:45:00.000Z",
        },
      ],
    });

    expect(result.selectedCount).toBe(2);
    expect(result.selectedArticleIds).toEqual(["a1", "a2"]);
    expect(await ports.store.listSelectedArticles()).toHaveLength(2);
    expect((await ports.store.listAuditRecords())[0].outcome).toBe("SELECTED");
    expect(ports.outboxEvents().map((e) => e.type)).toEqual(["den.news.freshness_sla.verified.v1"]);
  });

  it("fails closed on stale, missing, invalid, blank-articleId, or future-skewed timestamps with structured suppression telemetry and zero state corruption", async () => {
    const ports = createInMemoryFreshnessSlaPorts();
    const service = new EvNewsFeedFreshnessSlaGuardService(ports.store, ports.outbox, {
      freshnessWindowHours: 24,
      maxFutureSkewMinutes: 15,
      now: () => new Date("2026-12-30T00:00:00.000Z"),
    });

    // Blank articleId
    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "den137-blank-id",
        articles: [
          {
            articleId: "   ",
            title: "No ID",
            sourceUrl: "https://electrek.co/no-id",
            publishedAt: "2026-12-29T22:00:00.000Z",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "MISSING_ARTICLE_ID" });

    // Stale article (> 24h old)
    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "den137-stale",
        articles: [
          { articleId: "ok-1", title: "Fresh", sourceUrl: "https://electrek.co/fresh", publishedAt: "2026-12-29T20:00:00.000Z" },
          { articleId: "old-1", title: "Old", sourceUrl: "https://electrek.co/old", publishedAt: "2026-12-28T23:00:00.000Z" },
        ],
      }),
    ).rejects.toMatchObject({ code: "STALE_ARTICLE" });

    // Missing timestamp
    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "den137-missing",
        articles: [{ articleId: "miss-1", title: "No Date", sourceUrl: "https://electrek.co/nodate" }],
      }),
    ).rejects.toMatchObject({ code: "MISSING_TIMESTAMP" });

    // Invalid timestamp
    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "den137-invalid",
        articles: [{ articleId: "bad-1", title: "Bad Date", sourceUrl: "https://electrek.co/bad", publishedAt: "not-a-date" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_TIMESTAMP" });

    // Future-skewed timestamp (> 15m ahead)
    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "den137-future",
        articles: [{ articleId: "fut-1", title: "Future", sourceUrl: "https://electrek.co/fut", publishedAt: "2026-12-30T02:00:00.000Z" }],
      }),
    ).rejects.toBeInstanceOf(FeedFreshnessSlaError);

    // Empty digest
    await expect(
      service.validateAndSelectFreshDigest({ digestId: "den137-empty", articles: [] }),
    ).rejects.toMatchObject({ code: "EMPTY_DIGEST" });

    expect(await ports.store.listSelectedArticles()).toHaveLength(0);
    const telemetry = await ports.store.listSuppressionTelemetry();
    expect(telemetry.map((t) => t.reason)).toEqual([
      "MISSING_ARTICLE_ID",
      "STALE_ARTICLE",
      "MISSING_TIMESTAMP",
      "INVALID_TIMESTAMP",
      "FUTURE_TIMESTAMP",
    ]);
  });

  it("supports non-blocking pipeline suppression filtering with digestId validation and defensive cloning", async () => {
    const ports = createInMemoryFreshnessSlaPorts();
    const service = new EvNewsFeedFreshnessSlaGuardService(ports.store, ports.outbox, {
      freshnessWindowHours: 12,
      now: () => new Date("2026-12-30T00:00:00.000Z"),
    });

    await expect(service.filterFreshArticles("   ", [])).rejects.toMatchObject({
      code: "EMPTY_DIGEST",
    });

    const inputArticle = {
      articleId: "f1",
      title: "Recent",
      sourceUrl: "https://electrek.co/1",
      publishedAt: "2026-12-29T18:00:00.000Z",
    };
    const filtered = await service.filterFreshArticles("den137-filter-1", [
      inputArticle,
      { articleId: "s1", title: "Stale", sourceUrl: "https://electrek.co/2", publishedAt: "2026-12-29T00:00:00.000Z" },
    ]);

    expect(filtered.fresh.map((a) => a.articleId)).toEqual(["f1"]);
    inputArticle.title = "Mutated";
    expect(filtered.fresh[0].title).toBe("Recent");
    expect(filtered.suppressed).toHaveLength(1);
    expect(filtered.suppressed[0].reason).toBe("STALE_ARTICLE");
    expect(await ports.store.listSuppressionTelemetry()).toHaveLength(1);
  });

  it("documents DEN_FEED_FRESHNESS_SLA_HOURS and DEN_FEED_MAX_FUTURE_SKEW_MINUTES in nodejs/.env.example (12-Factor Factor III)", () => {
    const envExamplePath = path.resolve(process.cwd(), ".env.example");
    const envExample = fs.readFileSync(envExamplePath, "utf8");
    expect(envExample).toMatch(/^DEN_FEED_FRESHNESS_SLA_HOURS=24$/m);
    expect(envExample).toMatch(/^DEN_FEED_MAX_FUTURE_SKEW_MINUTES=15$/m);
  });
});
