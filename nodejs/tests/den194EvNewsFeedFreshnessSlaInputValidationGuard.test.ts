import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EvNewsFeedFreshnessSlaInputValidationGuardService,
  FRESHNESS_SLA_INPUT_VALIDATION_DEFAULTS,
  FeedFreshnessSlaInputValidationError,
  createInMemoryFreshnessSlaInputValidationPorts,
  parseFreshnessSlaInputValidationConfig,
  validateFreshnessSourceUrl,
} from "../src/services/freshnessSlaInputValidationGuard.js";

describe("DEN-194 EV news feed freshness SLA check & stale-article suppression: input validation", () => {
  it("parses Twelve-Factor freshness validation config safely without blank-env coercion", () => {
    expect(parseFreshnessSlaInputValidationConfig({}, {})).toEqual({
      freshnessWindowHours: FRESHNESS_SLA_INPUT_VALIDATION_DEFAULTS.freshnessWindowHours,
      maxFutureSkewMinutes: FRESHNESS_SLA_INPUT_VALIDATION_DEFAULTS.maxFutureSkewMinutes,
      maxArticlesPerDigest: FRESHNESS_SLA_INPUT_VALIDATION_DEFAULTS.maxArticlesPerDigest,
      maxTitleLength: FRESHNESS_SLA_INPUT_VALIDATION_DEFAULTS.maxTitleLength,
      maxUrlLength: FRESHNESS_SLA_INPUT_VALIDATION_DEFAULTS.maxUrlLength,
    });

    expect(
      parseFreshnessSlaInputValidationConfig(
        {},
        {
          DEN_FEED_FRESHNESS_VALIDATION_SLA_HOURS: "   ",
          DEN_FEED_FRESHNESS_VALIDATION_MAX_FUTURE_SKEW_MINUTES: "",
          DEN_FEED_FRESHNESS_VALIDATION_MAX_ARTICLES_PER_DIGEST: " ",
          DEN_FEED_FRESHNESS_VALIDATION_MAX_TITLE_LENGTH: "",
          DEN_FEED_FRESHNESS_VALIDATION_MAX_URL_LENGTH: " ",
        },
      ),
    ).toEqual({
      freshnessWindowHours: 24,
      maxFutureSkewMinutes: 15,
      maxArticlesPerDigest: 50,
      maxTitleLength: 240,
      maxUrlLength: 2048,
    });

    expect(
      parseFreshnessSlaInputValidationConfig(
        {},
        {
          DEN_FEED_FRESHNESS_VALIDATION_SLA_HOURS: "12",
          DEN_FEED_FRESHNESS_VALIDATION_MAX_FUTURE_SKEW_MINUTES: "0",
          DEN_FEED_FRESHNESS_VALIDATION_MAX_ARTICLES_PER_DIGEST: "20",
          DEN_FEED_FRESHNESS_VALIDATION_MAX_TITLE_LENGTH: "180",
          DEN_FEED_FRESHNESS_VALIDATION_MAX_URL_LENGTH: "1024",
        },
      ),
    ).toEqual({
      freshnessWindowHours: 12,
      maxFutureSkewMinutes: 0,
      maxArticlesPerDigest: 20,
      maxTitleLength: 180,
      maxUrlLength: 1024,
    });
  });

  it("validates article source URLs and blocks insecure, malformed, credentialed, oversized, and private/SSRF hosts", () => {
    expect(validateFreshnessSourceUrl("https://electrek.co/2026/12/30/ev-news")).toBe(
      "https://electrek.co/2026/12/30/ev-news",
    );

    const tooLong = `https://electrek.co/${"a".repeat(200)}`;
    expect(() => validateFreshnessSourceUrl(tooLong, { maxUrlLength: 100 })).toThrowError(
      FeedFreshnessSlaInputValidationError,
    );

    for (const badUrl of [
      "",
      "not-a-url",
      "https://electrek.co/bad\u0000null",
      "http://electrek.co/insecure",
      "ftp://electrek.co/file",
      "https://user:pass@ev-news.example.com/article",
      "https://localhost/internal", // 12f-allow: unit test SSRF rejection input
      "https://sub.localhost/internal", // 12f-allow: unit test SSRF rejection input
      "https://127.0.0.1/admin", // 12f-allow: unit test SSRF rejection input
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/private",
      "https://172.16.0.1/private",
      "https://192.168.1.1/private",
      "https://100.64.0.1/cgnat",
      "https://0.0.0.0/zero", // 12f-allow: unit test SSRF rejection input
      "https://[::1]/loopback",
      "https://[fc00::1]/ula",
      "https://[fe80::1]/linklocal",
      "https://service.internal/api",
      "https://host.local/status",
    ]) {
      expect(() => validateFreshnessSourceUrl(badUrl)).toThrowError(FeedFreshnessSlaInputValidationError);
    }
  });

  it("rejects malformed payloads, prototype pollution, unsafe IDs, injected/oversized titles, invalid URLs, duplicate IDs, and stale/invalid/future timestamps fail-closed", async () => {
    const ports = createInMemoryFreshnessSlaInputValidationPorts();
    const service = new EvNewsFeedFreshnessSlaInputValidationGuardService(ports.store, ports.outbox, {
      freshnessWindowHours: 24,
      maxFutureSkewMinutes: 15,
      maxArticlesPerDigest: 2,
      maxTitleLength: 80,
      now: () => new Date("2026-12-30T15:05:00.000Z"),
    });

    await expect(service.validateAndSelectFreshDigest(null)).rejects.toMatchObject({ code: "MALFORMED_PAYLOAD" });
    await expect(service.validateAndSelectFreshDigest(["bad"])).rejects.toMatchObject({ code: "MALFORMED_PAYLOAD" });

    const pollutedRoot = JSON.parse('{"__proto__":{"polluted":true},"digestId":"d1","articles":[]}');
    await expect(service.validateAndSelectFreshDigest(pollutedRoot)).rejects.toMatchObject({
      code: "MALFORMED_PAYLOAD",
    });

    await expect(
      service.validateAndSelectFreshDigest({ digestId: "../bad", articles: [] }),
    ).rejects.toMatchObject({ code: "INVALID_DIGEST_ID" });

    await expect(
      service.validateAndSelectFreshDigest({ digestId: "d-empty", articles: [] }),
    ).rejects.toMatchObject({ code: "EMPTY_DIGEST" });

    const validArticle = {
      articleId: "a1",
      title: "Valid EV Story",
      sourceUrl: "https://electrek.co/1",
      publishedAt: "2026-12-30T14:00:00.000Z",
    };

    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "d-too-large",
        articles: [
          validArticle,
          { ...validArticle, articleId: "a2" },
          { ...validArticle, articleId: "a3" },
        ],
      }),
    ).rejects.toMatchObject({ code: "DIGEST_TOO_LARGE" });

    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "d-bad-item",
        articles: [null],
      }),
    ).rejects.toMatchObject({ code: "MALFORMED_PAYLOAD" });

    const pollutedArticle = JSON.parse(
      '{"__proto__":{"x":1},"articleId":"a1","title":"OK","sourceUrl":"https://electrek.co/1","publishedAt":"2026-12-30T14:00:00.000Z"}',
    );
    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "d-polluted-art",
        articles: [pollutedArticle],
      }),
    ).rejects.toMatchObject({ code: "MALFORMED_PAYLOAD" });

    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "d-bad-art-id",
        articles: [{ ...validArticle, articleId: "../evil" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARTICLE_ID" });

    for (const badTitle of [
      "   ",
      "EV <script>alert(1)</script>",
      "Click javascript:void(0)",
      "Bad\u0000Title",
      "X".repeat(81),
    ]) {
      await expect(
        service.validateAndSelectFreshDigest({
          digestId: "d-bad-title",
          articles: [{ ...validArticle, title: badTitle }],
        }),
      ).rejects.toMatchObject({ code: "INVALID_TITLE" });
    }

    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "d-bad-url",
        articles: [{ ...validArticle, sourceUrl: "http://electrek.co/insecure" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_SOURCE_URL" });

    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "d-dup-id",
        articles: [validArticle, { ...validArticle }],
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_ARTICLE_ID" });

    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "d-missing-ts",
        articles: [{ ...validArticle, publishedAt: "" }],
      }),
    ).rejects.toMatchObject({ code: "MISSING_TIMESTAMP" });

    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "d-invalid-ts",
        articles: [{ ...validArticle, publishedAt: "not-a-timestamp" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_TIMESTAMP" });

    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "d-future-ts",
        articles: [{ ...validArticle, publishedAt: "2026-12-30T17:00:00.000Z" }],
      }),
    ).rejects.toMatchObject({ code: "FUTURE_TIMESTAMP" });

    await expect(
      service.validateAndSelectFreshDigest({
        digestId: "d-stale",
        articles: [
          validArticle,
          { ...validArticle, articleId: "old-1", publishedAt: "2026-12-28T10:00:00.000Z" },
        ],
      }),
    ).rejects.toMatchObject({ code: "STALE_ARTICLE" });

    expect(await ports.store.listSelectedArticles()).toHaveLength(0);
    expect((await ports.store.listSuppressionTelemetry()).length).toBeGreaterThanOrEqual(12);
  });

  it("selects valid fresh digests atomically and supports non-blocking validated pipeline filtering", async () => {
    const ports = createInMemoryFreshnessSlaInputValidationPorts();
    const service = new EvNewsFeedFreshnessSlaInputValidationGuardService(ports.store, ports.outbox, {
      freshnessWindowHours: 24,
      maxFutureSkewMinutes: 15,
    });

    const recentIso = new Date(Date.now() - 30 * 60_000).toISOString();
    const staleIso = new Date(Date.now() - 48 * 60 * 60_000).toISOString();

    const selected = await service.validateAndSelectFreshDigest({
      digestId: "den194-live-digest",
      actorRole: "ingestion-worker",
      articles: [
        {
          articleId: "live-1",
          title: "EV Fleet Electrification Milestone",
          sourceUrl: "https://electrek.co/2026/12/30/fleet",
          publishedAt: recentIso,
        },
      ],
    });
    expect(selected.selectedCount).toBe(1);
    expect(selected.digestFingerprint).toMatch(/^[a-f0-9]{64}$/);

    // Non-blocking filtering rejects malformed root fail-closed
    await expect(service.filterValidatedFreshArticles(null)).rejects.toMatchObject({ code: "MALFORMED_PAYLOAD" });
    await expect(
      service.filterValidatedFreshArticles({ digestId: "bad id with spaces", articles: [] }),
    ).rejects.toMatchObject({ code: "INVALID_DIGEST_ID" });
    await expect(
      service.filterValidatedFreshArticles({ digestId: "d-filter-non-arr", articles: "nope" }),
    ).rejects.toMatchObject({ code: "MALFORMED_PAYLOAD" });

    const filtered = await service.filterValidatedFreshArticles({
      digestId: "den194-filter-1",
      actorRole: "ingestion-worker",
      articles: [
        {
          articleId: "fresh-f1",
          title: "Fresh Charging Standard",
          sourceUrl: "https://insideevs.com/news/fresh-f1",
          publishedAt: recentIso,
        },
        {
          articleId: "stale-s1",
          title: "Old News",
          sourceUrl: "https://electrek.co/old-s1",
          publishedAt: staleIso,
        },
        {
          articleId: "xss-s2",
          title: "<script>bad()</script>",
          sourceUrl: "https://electrek.co/xss-s2",
          publishedAt: recentIso,
        },
      ],
    });
    expect(filtered.fresh.map((a) => a.articleId)).toEqual(["fresh-f1"]);
    expect(filtered.suppressed.map((s) => s.reason)).toEqual(["STALE_ARTICLE", "INVALID_TITLE"]);
    expect(ports.outboxEvents().some((e) => e.type === "den.news.freshness_sla.input_validated.v1")).toBe(true);
  });

  it("documents DEN_FEED_FRESHNESS_VALIDATION_* environment variables in nodejs/.env.example (12-Factor Factor III)", () => {
    const envExamplePath = path.resolve(process.cwd(), ".env.example");
    const envExample = fs.readFileSync(envExamplePath, "utf8");
    expect(envExample).toMatch(/^DEN_FEED_FRESHNESS_VALIDATION_SLA_HOURS=24$/m);
    expect(envExample).toMatch(/^DEN_FEED_FRESHNESS_VALIDATION_MAX_FUTURE_SKEW_MINUTES=15$/m);
    expect(envExample).toMatch(/^DEN_FEED_FRESHNESS_VALIDATION_MAX_ARTICLES_PER_DIGEST=50$/m);
    expect(envExample).toMatch(/^DEN_FEED_FRESHNESS_VALIDATION_MAX_TITLE_LENGTH=240$/m);
    expect(envExample).toMatch(/^DEN_FEED_FRESHNESS_VALIDATION_MAX_URL_LENGTH=2048$/m);
  });
});
