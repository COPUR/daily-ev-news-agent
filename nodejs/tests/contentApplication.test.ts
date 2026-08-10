import { ArticleStatus, Topic } from "../src/domain/persistence.js";
import { describe, expect, it, vi } from "vitest";
import {
  runContentEnrichmentApplication,
  runContentNormalizationApplication,
  transitionArticleStatus,
} from "../src/services/content/application.js";

describe("content application", () => {
  const oid = (value: number) => value.toString(16).padStart(24, "0");
  it("normalizes raw items and marks low-signal rows as ignored while preserving accepted rows", async () => {
    const createdArticles: any[] = [];
    const result = await runContentNormalizationApplication({
      runId: "run-content-1",
      canonicalDomain: (url) => new URL(url).hostname,
      persistence: {
        async listRawItemsByRunId() {
          return [
            {
              id: oid(1),
              sourceId: oid(10),
              title: "Agentic long-horizon benchmark",
              url: "https://example.com/a",
              normalizedUrl: "https://example.com/a",
              publishedAt: new Date("2026-02-26T10:00:00.000Z"),
              author: null,
              summary: "OpenAI long-horizon tasks and codex-spark coverage.",
              rawPayload: {
                signal: {
                  accepted: true,
                  signalScore: 4.1,
                  jargonScore: 6.5,
                  trendPack: "openai_long_horizon_tasks",
                  is2026Trend: true,
                  minSignalScore: 2,
                  signals: { include_hits: ["long-horizon"] },
                },
              },
            },
            {
              id: oid(2),
              sourceId: oid(10),
              title: "Sponsored rumor digest",
              url: "https://example.com/b",
              normalizedUrl: "https://example.com/b",
              publishedAt: new Date("2026-02-26T10:01:00.000Z"),
              author: null,
              summary: "Rumor style content.",
              rawPayload: {
                signal: {
                  accepted: false,
                  signalScore: 0.3,
                  jargonScore: 0.2,
                  trendPack: null,
                  is2026Trend: false,
                  minSignalScore: 2,
                  skipReason: "exclude_keyword:rumor",
                  signals: { exclude_hits: ["rumor"] },
                },
              },
            },
            {
              id: oid(3),
              sourceId: oid(10),
              title: "Missing date row",
              url: "https://example.com/c",
              normalizedUrl: "https://example.com/c",
              publishedAt: null,
              author: null,
              summary: "Should be skipped due to invariant.",
              rawPayload: {},
            },
          ];
        },
        async loadSource() {
          return {
            id: oid(10),
            tags: ["AI", "AV"],
          };
        },
        async createArticle(input) {
          createdArticles.push(input);
        },
      },
    });

    expect(result.created).toBe(2);
    expect(result.accepted).toBe(1);
    expect(result.rejected).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.invariantViolations.map((item) => item.code)).toContain("raw_item_published_at_missing");

    expect(createdArticles).toHaveLength(2);
    expect(createdArticles[0].status).toBe(ArticleStatus.new);
    expect(createdArticles[0].topic).toBe(Topic.AV);
    expect(createdArticles[0].trendPack).toBe("openai_long_horizon_tasks");

    expect(createdArticles[1].status).toBe(ArticleStatus.ignored);
    const rejectedFacts = createdArticles[1].extractedFacts || {};
    expect(String(rejectedFacts?.ingestion?.skip_reason || "")).toContain("exclude_keyword");
  });

  it("enriches article candidates with bounded concurrency", async () => {
    const order: string[] = [];
    const result = await runContentEnrichmentApplication({
      runId: "run-content-2",
      limit: 10,
      concurrency: 3,
      persistence: {
        async listArticlesForEnrichment() {
          return [{ id: oid(11) }, { id: oid(12) }, { id: oid(13) }, { id: oid(14) }];
        },
        async countArticlesStillMissingEnrichment() {
          return 1;
        },
      },
      enricher: {
        async enrichArticle(articleId) {
          order.push(articleId);
        },
      },
    });

    expect(result).toEqual({
      attempted: 4,
      enriched: 4,
      missingAfter: 1,
    });
    expect(order.sort()).toEqual([oid(11), oid(12), oid(13), oid(14)]);
  });

  it("enforces transition invariants through transitionArticleStatus", async () => {
    const persist = vi.fn(async () => undefined);
    await expect(
      transitionArticleStatus({
        articleId: oid(77),
        toStatus: ArticleStatus.selected,
        reason: "manual",
        fromStatus: ArticleStatus.ignored,
        persistence: {
          async loadArticleStatus() {
            return ArticleStatus.ignored;
          },
          async persistArticleStatus(articleId, status) {
            await persist(articleId, status);
          },
        },
      }),
    ).rejects.toThrow("transition rejected");
    expect(persist).not.toHaveBeenCalled();
  });
});
