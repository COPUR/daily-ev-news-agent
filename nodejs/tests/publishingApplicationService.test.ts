import { ArticleStatus, Topic, type Article } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import type {
  PublishingDraftPort,
  PublishingPersistencePort,
  PublishingPostGenerationPort,
  PublishingRankingPort,
} from "../src/services/publishing/ports.js";
import { PublishingApplicationService } from "../src/services/publishing/service.js";

function createArticle(id: number, overrides?: Partial<Article>): Article {
  const now = new Date("2026-02-26T12:00:00.000Z");
  return {
    id,
    sourceId: 1,
    rawItemId: null,
    title: `Article ${id}`,
    url: `https://example.com/${id}`,
    normalizedUrl: `https://example.com/${id}`,
    canonicalDomain: "example.com",
    publishedAt: now,
    author: null,
    summary: `Summary ${id}`,
    fullText: `Full text ${id}`,
    language: "en",
    tagsJson: "[]",
    entitiesJson: null,
    topic: Topic.EV,
    sentiment: null,
    simhashValue: null,
    contentFingerprint: null,
    embedding: null,
    status: ArticleStatus.new,
    clusterId: null,
    relevanceScore: null,
    signalsJson: null,
    jargonScore: null,
    trendPack: null,
    is2026Trend: false,
    extractedFactsJson: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createEmptyPersistence(): PublishingPersistencePort {
  const fail = async () => {
    throw new Error("unexpected persistence call");
  };
  return {
    findDailyPostByDate: fail,
    deleteDailyPost: fail,
    listDailyPostItems: fail,
    listArticlesByIds: fail,
    listArticlesWithinWindow: fail,
    listDedupClusters: fail,
    updateArticleRelevance: fail,
    transitionArticleToSelected: fail,
    enrichArticle: fail,
    createDailyPost: fail,
    createDailyPostItem: fail,
  };
}

describe("publishing application service", () => {
  it("reuses existing english post and refreshes newsletter draft", async () => {
    const article = createArticle(11);
    const draftWriter: PublishingDraftPort = {
      upsertPipelineDraft: vi.fn(async () => undefined),
    };

    const persistence: PublishingPersistencePort = {
      ...createEmptyPersistence(),
      findDailyPostByDate: vi.fn(async () => ({
        id: 77,
        headline: "Existing",
        contentMarkdown: "# Existing",
        contentText: "Existing",
        metadataJson: JSON.stringify({
          output_language: "en",
          citation_catalog: [
            {
              citation_id: "A9",
              article_id: 11,
              url: "https://example.com/11",
              title: "Article 11",
            },
          ],
        }),
      })),
      listDailyPostItems: vi.fn(async () => [{ articleId: 11, position: 1 }]),
      listArticlesByIds: vi.fn(async () => [article]),
    };

    const ranking: PublishingRankingPort = {
      scoreArticle: vi.fn(() => 1),
      selectTopArticles: vi.fn(() => []),
    };

    const postGeneration: PublishingPostGenerationPort = {
      generateDailyPost: vi.fn(async () => {
        throw new Error("should not be called");
      }),
    };

    const service = new PublishingApplicationService(persistence, ranking, postGeneration, draftWriter);

    const result = await service.runDailyPublishing({
      runId: "run-publish-1",
      forcePost: false,
      lookbackDays: 3,
      dailyItemsMin: 3,
      dailyItemsMax: 7,
      dailyItemsTarget: 5,
      now: new Date("2026-02-26T10:00:00.000Z"),
    });

    expect(result).toEqual({
      selectedCount: 1,
      selectedArticleIds: [11],
      generatedPostId: 77,
      reusedExistingPost: true,
      outputLanguage: "en",
    });
    expect(ranking.selectTopArticles).not.toHaveBeenCalled();
    expect(postGeneration.generateDailyPost).not.toHaveBeenCalled();
    expect(draftWriter.upsertPipelineDraft).toHaveBeenCalledTimes(1);
  });

  it("generates new post through publishing ports and persists ranking artifacts", async () => {
    const selectedA = createArticle(21, { fullText: null });
    const selectedB = createArticle(22, { fullText: "Already enriched" });
    const refreshedA = createArticle(21, { fullText: "Fetched full text" });
    const refreshedB = createArticle(22, { fullText: "Already enriched" });

    const draftWriter: PublishingDraftPort = {
      upsertPipelineDraft: vi.fn(async () => undefined),
    };

    const persistence: PublishingPersistencePort = {
      ...createEmptyPersistence(),
      findDailyPostByDate: vi.fn(async () => null),
      listArticlesWithinWindow: vi.fn(async () => [selectedA, selectedB]),
      listDedupClusters: vi.fn(async () => []),
      listArticlesByIds: vi.fn(async () => [refreshedA, refreshedB]),
      enrichArticle: vi.fn(async () => undefined),
      updateArticleRelevance: vi.fn(async () => undefined),
      transitionArticleToSelected: vi.fn(async () => undefined),
      createDailyPost: vi.fn(async () => ({
        id: 301,
        headline: "Daily EV Brief",
        contentMarkdown: "# Daily EV Brief",
        contentText: "Daily EV Brief",
      })),
      createDailyPostItem: vi.fn(async () => undefined),
    };

    const ranking: PublishingRankingPort = {
      scoreArticle: vi.fn((article) => article.id / 10),
      selectTopArticles: vi.fn((articles) => articles.slice(0, 2)),
    };

    const postGeneration: PublishingPostGenerationPort = {
      generateDailyPost: vi.fn(async () => ({
        headline: "Daily EV Brief",
        markdown: "# Daily EV Brief",
        text: "Daily EV Brief",
        provider: "rule-based",
        promptSnapshot: { source: "test" },
        citationCatalog: undefined,
      })),
    };

    const service = new PublishingApplicationService(persistence, ranking, postGeneration, draftWriter);

    const result = await service.runDailyPublishing({
      runId: "run-publish-2",
      forcePost: false,
      lookbackDays: 3,
      dailyItemsMin: 1,
      dailyItemsMax: 5,
      dailyItemsTarget: 2,
      now: new Date("2026-02-26T11:00:00.000Z"),
    });

    expect(result).toEqual({
      selectedCount: 2,
      selectedArticleIds: [21, 22],
      generatedPostId: 301,
      reusedExistingPost: false,
      outputLanguage: "en",
    });
    expect(postGeneration.generateDailyPost).toHaveBeenCalledTimes(1);
    expect(persistence.updateArticleRelevance).toHaveBeenCalledTimes(2);
    expect(persistence.transitionArticleToSelected).toHaveBeenCalledTimes(2);
    expect(persistence.createDailyPostItem).toHaveBeenCalledTimes(2);
    expect(draftWriter.upsertPipelineDraft).toHaveBeenCalledTimes(1);
  });

  it("drops non-english legacy post before regeneration and exits cleanly when nothing selected", async () => {
    const draftWriter: PublishingDraftPort = {
      upsertPipelineDraft: vi.fn(async () => undefined),
    };

    const persistence: PublishingPersistencePort = {
      ...createEmptyPersistence(),
      findDailyPostByDate: vi.fn(async () => ({
        id: 909,
        headline: "Legacy",
        contentMarkdown: "legacy",
        contentText: "legacy",
        metadataJson: JSON.stringify({ output_language: "tr" }),
      })),
      deleteDailyPost: vi.fn(async () => undefined),
      listArticlesWithinWindow: vi.fn(async () => []),
      listDedupClusters: vi.fn(async () => []),
    };

    const ranking: PublishingRankingPort = {
      scoreArticle: vi.fn(() => 0),
      selectTopArticles: vi.fn(() => []),
    };

    const postGeneration: PublishingPostGenerationPort = {
      generateDailyPost: vi.fn(async () => {
        throw new Error("should not generate when there are no selected articles");
      }),
    };

    const service = new PublishingApplicationService(persistence, ranking, postGeneration, draftWriter);

    const result = await service.runDailyPublishing({
      runId: "run-publish-3",
      forcePost: false,
      lookbackDays: 3,
      dailyItemsMin: 1,
      dailyItemsMax: 5,
      dailyItemsTarget: 2,
      now: new Date("2026-02-26T12:00:00.000Z"),
    });

    expect(result).toEqual({
      selectedCount: 0,
      selectedArticleIds: [],
      generatedPostId: undefined,
      reusedExistingPost: false,
      outputLanguage: "en",
    });
    expect(persistence.deleteDailyPost).toHaveBeenCalledWith(909);
    expect(draftWriter.upsertPipelineDraft).not.toHaveBeenCalled();
  });
});
