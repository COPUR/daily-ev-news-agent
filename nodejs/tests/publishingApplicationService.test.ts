import { ArticleStatus, Topic, type ArticleRecord as Article } from "../src/domain/persistence.js";
import { describe, expect, it, vi } from "vitest";
import type {
  PublishingDraftPort,
  PublishingEditorialShadowPort,
  PublishingPersistencePort,
  PublishingPostGenerationPort,
  PublishingRankingPort,
} from "../src/services/publishing/ports.js";
import { PublishingApplicationService } from "../src/services/publishing/service.js";

function createArticle(id: number, overrides?: Partial<Article>): Article {
  const now = new Date("2026-02-26T12:00:00.000Z");
  const articleId = id.toString(16).padStart(24, "0");
  return {
    id: articleId,
    sourceId: "000000000000000000000001",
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
    tags: [],
    entities: null,
    topic: Topic.EV,
    sentiment: null,
    simhashValue: null,
    contentFingerprint: null,
    embedding: null,
    status: ArticleStatus.new,
    clusterId: null,
    relevanceScore: null,
    signals: null,
    jargonScore: null,
    trendPack: null,
    is2026Trend: false,
    extractedFacts: null,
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
  const oid = (value: number) => value.toString(16).padStart(24, "0");
  it("reuses existing english post and refreshes newsletter draft", async () => {
    const article = createArticle(11);
    const draftWriter: PublishingDraftPort = {
      upsertPipelineDraft: vi.fn(async () => undefined),
    };

    const persistence: PublishingPersistencePort = {
      ...createEmptyPersistence(),
      findDailyPostByDate: vi.fn(async () => ({
        id: oid(77),
        headline: "Existing",
        contentMarkdown: "# Existing",
        contentText: "Existing",
        metadata: {
          output_language: "en",
          citation_catalog: [
            {
              citation_id: "A9",
              article_id: oid(11),
              url: "https://example.com/11",
              title: "Article 11",
            },
          ],
        },
      })),
      listDailyPostItems: vi.fn(async () => [{ articleId: oid(11), position: 1 }]),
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
      selectedArticleIds: [oid(11)],
      generatedPostId: oid(77),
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
        id: oid(301),
        headline: "Daily EV Brief",
        contentMarkdown: "# Daily EV Brief",
        contentText: "Daily EV Brief",
      })),
      createDailyPostItem: vi.fn(async () => undefined),
    };

    const ranking: PublishingRankingPort = {
      scoreArticle: vi.fn((article) => Number.parseInt(article.id.slice(-4), 16) / 10),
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
    const editorialShadow: PublishingEditorialShadowPort = {
      observe: vi.fn(async () => undefined),
    };

    const service = new PublishingApplicationService(persistence, ranking, postGeneration, draftWriter, editorialShadow);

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
      selectedArticleIds: [oid(21), oid(22)],
      generatedPostId: oid(301),
      reusedExistingPost: false,
      outputLanguage: "en",
      generatedBy: "rule-based",
    });
    expect(postGeneration.generateDailyPost).toHaveBeenCalledTimes(1);
    expect(editorialShadow.observe).toHaveBeenCalledWith({
      pipelineRunId: "run-publish-2",
      articles: [
        expect.objectContaining({ articleId: oid(21), fallbackText: "Fetched full text" }),
        expect.objectContaining({ articleId: oid(22), fallbackText: "Already enriched" }),
      ],
    });
    expect(persistence.updateArticleRelevance).toHaveBeenCalledTimes(2);
    expect(persistence.transitionArticleToSelected).toHaveBeenCalledTimes(2);
    expect(persistence.createDailyPostItem).toHaveBeenCalledTimes(2);
    expect(draftWriter.upsertPipelineDraft).toHaveBeenCalledTimes(1);
  });

  it("continues deterministic publishing when shadow observation is unavailable", async () => {
    const article = createArticle(31, { fullText: "Full text 31" });
    const draftWriter: PublishingDraftPort = { upsertPipelineDraft: vi.fn(async () => undefined) };
    const persistence: PublishingPersistencePort = {
      ...createEmptyPersistence(),
      findDailyPostByDate: vi.fn(async () => null),
      listArticlesWithinWindow: vi.fn(async () => [article]),
      listDedupClusters: vi.fn(async () => []),
      updateArticleRelevance: vi.fn(async () => undefined),
      transitionArticleToSelected: vi.fn(async () => undefined),
      createDailyPost: vi.fn(async () => ({
        id: oid(302),
        headline: "Daily EV Brief",
        contentMarkdown: "# Daily EV Brief",
        contentText: "Daily EV Brief",
      })),
      createDailyPostItem: vi.fn(async () => undefined),
    };
    const ranking: PublishingRankingPort = {
      scoreArticle: vi.fn(() => 1),
      selectTopArticles: vi.fn(() => [article]),
    };
    const postGeneration: PublishingPostGenerationPort = {
      generateDailyPost: vi.fn(async () => ({
        headline: "Daily EV Brief",
        markdown: "# Daily EV Brief",
        text: "Daily EV Brief",
        provider: "rule-based",
        promptSnapshot: { source: "test" },
      })),
    };
    const editorialShadow: PublishingEditorialShadowPort = {
      observe: vi.fn(async () => {
        throw new Error("shadow provider unavailable");
      }),
    };
    const service = new PublishingApplicationService(persistence, ranking, postGeneration, draftWriter, editorialShadow);

    const result = await service.runDailyPublishing({
      runId: "run-publish-shadow-failure",
      forcePost: false,
      lookbackDays: 3,
      dailyItemsMin: 1,
      dailyItemsMax: 5,
      dailyItemsTarget: 1,
      now: new Date("2026-02-26T11:00:00.000Z"),
    });

    expect(result.generatedPostId).toBe(oid(302));
    expect(postGeneration.generateDailyPost).toHaveBeenCalledWith([article], "en");
    expect(persistence.transitionArticleToSelected).toHaveBeenCalledWith({
      articleId: oid(31),
      fromStatus: article.status,
    });
    expect(draftWriter.upsertPipelineDraft).toHaveBeenCalledTimes(1);
  });

  it("honors Turkish output when explicitly requested", async () => {
    const article = createArticle(41, { fullText: "Full text 41" });
    const draftWriter: PublishingDraftPort = { upsertPipelineDraft: vi.fn(async () => undefined) };
    const persistence: PublishingPersistencePort = {
      ...createEmptyPersistence(),
      findDailyPostByDate: vi.fn(async () => null),
      listArticlesWithinWindow: vi.fn(async () => [article]),
      listDedupClusters: vi.fn(async () => []),
      updateArticleRelevance: vi.fn(async () => undefined),
      transitionArticleToSelected: vi.fn(async () => undefined),
      createDailyPost: vi.fn(async () => ({
        id: oid(303),
        headline: "Gunluk EV Bulteni",
        contentMarkdown: "# Gunluk EV Bulteni",
        contentText: "Gunluk EV Bulteni",
      })),
      createDailyPostItem: vi.fn(async () => undefined),
    };
    const ranking: PublishingRankingPort = {
      scoreArticle: vi.fn(() => 1),
      selectTopArticles: vi.fn(() => [article]),
    };
    const postGeneration: PublishingPostGenerationPort = {
      generateDailyPost: vi.fn(async () => ({
        headline: "Gunluk EV Bulteni",
        markdown: "# Gunluk EV Bulteni",
        text: "Gunluk EV Bulteni",
        provider: "rule-based",
        promptSnapshot: { source: "test" },
      })),
    };

    const service = new PublishingApplicationService(persistence, ranking, postGeneration, draftWriter);
    const result = await service.runDailyPublishing({
      runId: "run-publish-tr",
      forcePost: false,
      lookbackDays: 3,
      dailyItemsMin: 1,
      dailyItemsMax: 5,
      dailyItemsTarget: 1,
      outputLanguage: "tr",
      now: new Date("2026-02-26T11:00:00.000Z"),
    });

    expect(result.outputLanguage).toBe("tr");
    expect(postGeneration.generateDailyPost).toHaveBeenCalledWith([article], "tr");
    expect(persistence.createDailyPost).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ output_language: "tr" }),
    }));
    expect(draftWriter.upsertPipelineDraft).toHaveBeenCalledWith(expect.objectContaining({ outputLanguage: "tr" }));
  });

  it("drops non-english legacy post before regeneration and exits cleanly when nothing selected", async () => {
    const draftWriter: PublishingDraftPort = {
      upsertPipelineDraft: vi.fn(async () => undefined),
    };

    const persistence: PublishingPersistencePort = {
      ...createEmptyPersistence(),
      findDailyPostByDate: vi.fn(async () => ({
        id: oid(909),
        headline: "Legacy",
        contentMarkdown: "legacy",
        contentText: "legacy",
        metadata: { output_language: "tr" },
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
    expect(persistence.deleteDailyPost).toHaveBeenCalledWith(oid(909));
    expect(draftWriter.upsertPipelineDraft).not.toHaveBeenCalled();
  });
});
