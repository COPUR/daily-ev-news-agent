import { describe, expect, it } from "vitest";
import {
  EvNewsFeedFreshnessSlaGuardService,
  FeedFreshnessSlaError,
  createInMemoryFeedFreshnessSlaPorts,
  parseFreshnessSlaConfig,
  verifyArticleTimestamp,
} from "../src/services/ingestion/feedFreshnessSlaGuard.js";

describe("DEN-153 EV news feed freshness SLA check and stale-article suppression", () => {
  const fixedNow = new Date("2026-12-30T12:00:00.000Z");

  it("parses Twelve-Factor freshness SLA config from env with safe defaults and bounds checks", () => {
    expect(parseFreshnessSlaConfig(undefined, {})).toEqual({
      maxAgeHours: 24,
      maxFutureSkewMinutes: 15,
      requireExplicitTimezone: true,
    });
    expect(
      parseFreshnessSlaConfig(undefined, {
        DEN_FEED_FRESHNESS_MAX_AGE_HOURS: "12",
        DEN_FEED_MAX_FUTURE_SKEW_MINUTES: "5",
        DEN_FEED_REQUIRE_EXPLICIT_TIMEZONE: "false",
      }),
    ).toEqual({
      maxAgeHours: 12,
      maxFutureSkewMinutes: 5,
      requireExplicitTimezone: false,
    });
    expect(
      parseFreshnessSlaConfig(undefined, {
        DEN_FEED_FRESHNESS_MAX_AGE_HOURS: "-3",
        DEN_FEED_MAX_FUTURE_SKEW_MINUTES: "not-a-number",
      }),
    ).toEqual({
      maxAgeHours: 24,
      maxFutureSkewMinutes: 15,
      requireExplicitTimezone: true,
    });
  });

  it("verifies timestamps within SLA window and rejects missing, timezone-less, malformed, future, and stale values", () => {
    const strictCfg = { maxAgeHours: 24, maxFutureSkewMinutes: 15, requireExplicitTimezone: true };

    const ok = verifyArticleTimestamp("2026-12-30T10:00:00.000Z", fixedNow, strictCfg);
    expect(ok.verifiedPublishedAt).toBe("2026-12-30T10:00:00.000Z");
    expect(ok.ageMinutes).toBe(120);

    const okOffset = verifyArticleTimestamp("2026-12-30T13:00:00+02:00", fixedNow, strictCfg);
    expect(okOffset.verifiedPublishedAt).toBe("2026-12-30T11:00:00.000Z");
    expect(okOffset.ageMinutes).toBe(60);

    const okSlightFuture = verifyArticleTimestamp("2026-12-30T12:10:00Z", fixedNow, strictCfg);
    expect(okSlightFuture.ageMinutes).toBe(0);

    const relaxed = verifyArticleTimestamp("2026-12-30T11:00:00", fixedNow, {
      ...strictCfg,
      requireExplicitTimezone: false,
    });
    expect(relaxed.verifiedPublishedAt).toBeTruthy();

    expect(() => verifyArticleTimestamp("", fixedNow, strictCfg)).toThrowError(
      expect.objectContaining({ code: "MISSING_ARTICLE_TIMESTAMP" }),
    );
    expect(() => verifyArticleTimestamp("2026-12-30T11:00:00", fixedNow, strictCfg)).toThrowError(
      expect.objectContaining({ code: "INVALID_ARTICLE_TIMESTAMP" }),
    );
    expect(() => verifyArticleTimestamp("not-a-date", fixedNow, strictCfg)).toThrowError(
      expect.objectContaining({ code: "INVALID_ARTICLE_TIMESTAMP" }),
    );
    expect(() => verifyArticleTimestamp("2026-12-30T13:30:00Z", fixedNow, strictCfg)).toThrowError(
      expect.objectContaining({ code: "FUTURE_ARTICLE_TIMESTAMP" }),
    );
    expect(() => verifyArticleTimestamp("2026-12-28T11:59:59Z", fixedNow, strictCfg)).toThrowError(
      expect.objectContaining({ code: "STALE_ARTICLE_EXCEEDED_SLA" }),
    );
  });

  it("atomically selects fresh articles and emits auditable verification telemetry", async () => {
    const ports = createInMemoryFeedFreshnessSlaPorts();
    const service = new EvNewsFeedFreshnessSlaGuardService(ports.store, ports.outbox, {
      maxAgeHours: 24,
      now: () => fixedNow,
    });

    const result = await service.selectFreshArticles({
      digestId: "den153-digest-ok",
      articles: [
        {
          articleId: "a1",
          title: "EV Sales Surge",
          sourceUrl: "https://electrek.co/2026/12/30/ev-sales",
          publishedAt: "2026-12-30T08:00:00Z",
        },
        {
          articleId: "a2",
          title: "Fast Charger Rollout",
          sourceUrl: "https://insideevs.com/news/2026/12/30/fast-chargers",
          publishedAt: "2026-12-29T12:00:00Z",
        },
      ],
    });

    expect(result.selectedCount).toBe(2);
    expect(result.evaluatedAt).toBe(fixedNow.toISOString());
    expect(result.selectedArticles.map((a) => a.articleId)).toEqual(["a1", "a2"]);
    expect(await ports.store.listSelectedArticles()).toHaveLength(2);
    expect((await ports.store.listAuditRecords())[0]).toMatchObject({
      digestId: "den153-digest-ok",
      outcome: "SELECTED",
      articleCount: 2,
    });
    expect(ports.outboxEvents().map((e) => e.type)).toEqual(["den.news.feed.freshness_verified.v1"]);
  });

  it("fails closed with zero partial commit and records suppression telemetry for stale, missing, invalid, future, or empty batches", async () => {
    const ports = createInMemoryFeedFreshnessSlaPorts();
    const service = new EvNewsFeedFreshnessSlaGuardService(ports.store, ports.outbox, {
      maxAgeHours: 24,
      maxFutureSkewMinutes: 15,
      now: () => fixedNow,
    });

    await expect(
      service.selectFreshArticles({ digestId: "digest-empty", articles: [] }),
    ).rejects.toMatchObject({ code: "EMPTY_FEED_BATCH" });

    await expect(
      service.selectFreshArticles({
        digestId: "digest-stale",
        articles: [
          {
            articleId: "a-ok",
            title: "Fresh",
            sourceUrl: "https://electrek.co/fresh",
            publishedAt: "2026-12-30T11:00:00Z",
          },
          {
            articleId: "a-stale",
            title: "Stale",
            sourceUrl: "https://electrek.co/stale",
            publishedAt: "2026-12-28T00:00:00Z",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "STALE_ARTICLE_EXCEEDED_SLA", articleId: "a-stale" });

    await expect(
      service.selectFreshArticles({
        digestId: "digest-missing-ts",
        articles: [
          {
            articleId: "a-missing",
            title: "No Timestamp",
            sourceUrl: "https://insideevs.com/no-ts",
            publishedAt: undefined,
          },
        ],
      }),
    ).rejects.toBeInstanceOf(FeedFreshnessSlaError);

    await expect(
      service.selectFreshArticles({
        digestId: "digest-future-ts",
        articles: [
          {
            articleId: "a-future",
            title: "Future Timestamp",
            sourceUrl: "https://insideevs.com/future",
            publishedAt: "2026-12-31T00:00:00Z",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "FUTURE_ARTICLE_TIMESTAMP", articleId: "a-future" });

    expect(await ports.store.listSelectedArticles()).toHaveLength(0);
    const suppressed = await ports.store.listSuppressedTelemetry();
    expect(suppressed).toHaveLength(3);
    expect(suppressed.map((s) => s.reason)).toEqual([
      "STALE_ARTICLE_EXCEEDED_SLA",
      "MISSING_ARTICLE_TIMESTAMP",
      "FUTURE_ARTICLE_TIMESTAMP",
    ]);
    const audits = await ports.store.listAuditRecords();
    expect(audits).toHaveLength(3);
    expect(audits.every((a) => a.outcome === "REJECTED")).toBe(true);
    expect(ports.outboxEvents().map((e) => e.type)).toEqual([
      "den.news.article.stale_suppressed.v1",
      "den.news.article.stale_suppressed.v1",
      "den.news.article.stale_suppressed.v1",
    ]);
  });
});
