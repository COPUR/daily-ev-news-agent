import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArticleRecord } from "../src/domain/persistence.js";
import type {
  NewsletterArticleVariantPort,
  NewsletterRepositoryPort,
  NewsletterRunLogPort,
} from "../src/services/newsletter/ports.js";

const ENV_SNAPSHOT = { ...process.env };
const MOCKED_MODULES = [
  "../src/services/newsletterStore.js",
  "../src/infrastructure/mongodb/models.js",
  "../src/services/articleVariants.js",
] as const;

function makeQuery(value: unknown) {
  return {
    lean: vi.fn(async () => value),
  };
}

function makeArticle(id: string): ArticleRecord {
  return {
    id,
    sourceId: "source-1",
    rawItemId: null,
    ingestionRunId: null,
    title: "EV Battery Breakthrough",
    url: "https://example.com/article",
    normalizedUrl: "https://example.com/article",
    canonicalDomain: "example.com",
    publishedAt: new Date("2026-10-01T00:00:00.000Z"),
    author: null,
    summary: "Summary",
    fullText: null,
    language: "en",
    tags: [],
    entities: null,
    topic: "BATTERY",
    sentiment: null,
    simhashValue: null,
    contentFingerprint: null,
    embedding: null,
    status: "selected",
    clusterId: null,
    relevanceScore: null,
    signals: null,
    jargonScore: null,
    trendPack: null,
    is2026Trend: false,
    extractedFacts: null,
    createdAt: new Date("2026-10-01T00:00:00.000Z"),
    updatedAt: new Date("2026-10-01T00:00:00.000Z"),
  };
}

describe("Newsletter adapters and application service coverage", () => {
  beforeAll(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in ENV_SNAPSHOT)) delete process.env[key];
    }
    Object.assign(process.env, ENV_SNAPSHOT);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    for (const id of MOCKED_MODULES) {
      vi.doUnmock(id);
    }
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterAll(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in ENV_SNAPSHOT)) delete process.env[key];
    }
    Object.assign(process.env, ENV_SNAPSHOT);
  });

  describe("NewsletterStoreAdapter", () => {
    it("delegates all repository port methods to newsletterStore()", async () => {
      vi.resetModules();
      const storeMock = {
        latestDocument: vi.fn(async () => ({ id: "latest" })),
        listDocuments: vi.fn(async () => ({ items: [], total: 0 })),
        getDocument: vi.fn(async () => ({ id: "doc-1" })),
        findPublishingContextForArticle: vi.fn(async () => ({ documentId: "doc-1" })),
        listVersions: vi.fn(async () => ({ items: [], total: 0 })),
        saveDraft: vi.fn(async () => ({ id: "saved" })),
        refineWithChatbot: vi.fn(async () => ({ id: "refined" })),
        authorize: vi.fn(async () => ({ id: "authorized" })),
        postDocumentToX: vi.fn(async () => ({ id: "posted" })),
        approveNewsItem: vi.fn(async () => ({ id: "approved" })),
        markManualPosted: vi.fn(async () => ({ id: "manual" })),
        markDeleted: vi.fn(async () => ({ id: "deleted" })),
        rollbackToVersion: vi.fn(async () => ({ id: "rolled" })),
        upsertPipelineDraft: vi.fn(async () => ({ id: "upserted" })),
        findDocumentByDailyPostId: vi.fn(async () => ({ id: "daily" })),
      };
      vi.doMock("../src/services/newsletterStore.js", () => ({
        newsletterStore: () => storeMock,
      }));

      const { NewsletterStoreAdapter } = await import("../src/services/newsletter/storeAdapter.js");
      const adapter = new NewsletterStoreAdapter();

      await expect(adapter.latestDocument()).resolves.toEqual({ id: "latest" });
      await expect(adapter.listDocuments("draft", 10, 0, "post_date", "asc")).resolves.toEqual({ items: [], total: 0 });
      await expect(adapter.getDocument("doc-1")).resolves.toEqual({ id: "doc-1" });
      await expect(adapter.findPublishingContextForArticle("000000000000000000000001", "tr")).resolves.toEqual({
        documentId: "doc-1",
      });
      await expect(adapter.listVersions({ documentId: "doc-1", language: "en" })).resolves.toEqual({
        items: [],
        total: 0,
      });
      await expect(
        adapter.saveDraft({
          documentId: "doc-1",
          collectionId: "c1",
          language: "en",
          headline: "H",
          contentMarkdown: "M",
          contentText: "T",
          tone: "neutral",
          contextLevel: "standard",
        }),
      ).resolves.toEqual({ id: "saved" });
      await expect(
        adapter.refineWithChatbot({
          documentId: "doc-1",
          collectionId: "c1",
          sourceLanguage: "en",
          targetLanguage: "tr",
          tone: "playful",
          contextLevel: "standard",
        }),
      ).resolves.toEqual({ id: "refined" });
      await expect(adapter.authorize("doc-1", "ok", { collectionId: "c1", language: "en" })).resolves.toEqual({
        id: "authorized",
      });
      await expect(adapter.postDocumentToX({ documentId: "doc-1", collectionId: "c1", language: "tr" })).resolves.toEqual({
        id: "posted",
      });
      await expect(
        adapter.approveNewsItem({
          documentId: "doc-1",
          collectionId: "c1",
          articleId: "000000000000000000000001",
          approved: true,
        }),
      ).resolves.toEqual({ id: "approved" });
      await expect(adapter.markManualPosted("doc-1", "note")).resolves.toEqual({ id: "manual" });
      await expect(adapter.markDeleted("doc-1", "note")).resolves.toEqual({ id: "deleted" });
      await expect(adapter.rollbackToVersion({ documentId: "doc-1", versionId: "v1" })).resolves.toEqual({
        id: "rolled",
      });
      await expect(
        adapter.upsertPipelineDraft({
          runId: "r1",
          postDate: "2026-10-01",
          dailyPostId: "d1",
          outputLanguage: "en",
          headline: "H",
          contentMarkdown: "M",
          contentText: "T",
          selectedNews: [],
        }),
      ).resolves.toEqual({ id: "upserted" });
      await expect(adapter.findDocumentByDailyPostId("d1")).resolves.toEqual({ id: "daily" });

      expect(storeMock.listDocuments).toHaveBeenCalledWith("draft", 10, 0, "post_date", "asc");
      expect(storeMock.authorize).toHaveBeenCalledWith("doc-1", "ok", { collectionId: "c1", language: "en" });
      expect(storeMock.markManualPosted).toHaveBeenCalledWith("doc-1", "note");
      expect(storeMock.markDeleted).toHaveBeenCalledWith("doc-1", "note");
    });
  });

  describe("NewsletterMongooseAdapter", () => {
    async function loadMongooseAdapter() {
      vi.resetModules();
      const ArticleModel = {
        find: vi.fn(() => makeQuery([])),
        updateOne: vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 })),
      };
      const PipelineRunModel = {
        exists: vi.fn(async () => null),
      };
      const PipelineLogModel = {
        create: vi.fn(async () => ({})),
      };

      vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
        ArticleModel,
        PipelineLogModel,
        PipelineRunModel,
      }));

      const { NewsletterMongooseAdapter } = await import("../src/infrastructure/mongodb/newsletterAdapter.js");
      return {
        adapter: new NewsletterMongooseAdapter(),
        ArticleModel,
        PipelineRunModel,
        PipelineLogModel,
      };
    }

    it("finds articles by ids and short-circuits on empty arrays", async () => {
      const { adapter, ArticleModel } = await loadMongooseAdapter();

      await expect(adapter.findArticlesByIds([])).resolves.toEqual([]);
      expect(ArticleModel.find).not.toHaveBeenCalled();

      ArticleModel.find.mockReturnValue(
        makeQuery([
          {
            _id: "000000000000000000000001",
            sourceId: "src-1",
            title: "Battery",
            url: "https://example.com/1",
            normalizedUrl: "https://example.com/1",
            language: "en",
          },
        ]),
      );
      const articles = await adapter.findArticlesByIds(["000000000000000000000001"]);
      expect(ArticleModel.find).toHaveBeenCalledWith({ _id: { $in: ["000000000000000000000001"] } });
      expect(articles).toHaveLength(1);
      expect(articles[0].id).toBe("000000000000000000000001");
    });

    it("upserts Turkish variants via update, push fallback, and concurrency error", async () => {
      const { adapter, ArticleModel } = await loadMongooseAdapter();
      const article = makeArticle("000000000000000000000001");

      // Case 1: updates existing variant
      ArticleModel.updateOne.mockResolvedValueOnce({ matchedCount: 1, modifiedCount: 1 });
      await adapter.upsertTurkishVariant({
        article,
        sourceLanguage: "en",
        tone: "playful",
        contextLevel: "standard",
        title: "TR Baslik",
        summary: "TR Ozet",
        provider: "mock",
        request: { api_key: "placeholder-value" },
        response: { ok: true },
      });
      expect(ArticleModel.updateOne).toHaveBeenCalledTimes(1);
      expect(ArticleModel.updateOne).toHaveBeenCalledWith(
        { _id: article.id, "variants.language": "tr" },
        {
          $set: expect.objectContaining({
            "variants.$.title": "TR Baslik",
            "variants.$.request": { api_key: "[REDACTED]" },
          }),
        },
      );

      // Case 2: pushes new variant when none existed
      ArticleModel.updateOne
        .mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 })
        .mockResolvedValueOnce({ matchedCount: 1, modifiedCount: 1 });
      await adapter.upsertTurkishVariant({
        article,
        sourceLanguage: "en",
        tone: "neutral",
        contextLevel: "standard",
        title: "TR Baslik 2",
        summary: "TR Ozet 2",
        provider: "mock",
        request: {},
        response: {},
      });
      expect(ArticleModel.updateOne).toHaveBeenCalledTimes(3);
      expect(ArticleModel.updateOne).toHaveBeenLastCalledWith(
        { _id: article.id, "variants.language": { $ne: "tr" } },
        {
          $push: {
            variants: expect.objectContaining({
              language: "tr",
              title: "TR Baslik 2",
            }),
          },
        },
      );

      // Case 3: throws when article missing or modified concurrently
      ArticleModel.updateOne
        .mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 })
        .mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 });
      await expect(
        adapter.upsertTurkishVariant({
          article,
          sourceLanguage: "en",
          tone: "neutral",
          contextLevel: "standard",
          title: "T",
          summary: "S",
          provider: "mock",
          request: {},
          response: {},
        }),
      ).rejects.toThrow(/was not found or its Turkish variant changed concurrently/);
    });

    it("checks run existence and appends redacted pipeline logs", async () => {
      const { adapter, PipelineRunModel, PipelineLogModel } = await loadMongooseAdapter();

      await expect(adapter.runExists("")).resolves.toBe(false);
      expect(PipelineRunModel.exists).not.toHaveBeenCalled();

      PipelineRunModel.exists.mockResolvedValueOnce({ _id: "run-1" });
      await expect(adapter.runExists("run-1")).resolves.toBe(true);

      PipelineRunModel.exists.mockResolvedValueOnce(null);
      await expect(adapter.runExists("run-2")).resolves.toBe(false);

      await adapter.appendLog({
        runId: "",
        level: "info",
        step: "turkish_news",
        message: "ignored",
      });
      expect(PipelineLogModel.create).not.toHaveBeenCalled();

      await adapter.appendLog({
        runId: "run-1",
        level: "warning",
        step: "turkish_news",
        message: "Logged event",
        payload: { secret: "placeholder-value" },
      });
      expect(PipelineLogModel.create).toHaveBeenCalledWith({
        runId: "run-1",
        level: "warning",
        step: "turkish_news",
        message: "Logged event",
        payload: { secret: "[REDACTED]" },
      });

      await adapter.appendLog({
        runId: "run-1",
        level: "info",
        step: "turkish_news",
        message: "No payload",
      });
      expect(PipelineLogModel.create).toHaveBeenLastCalledWith({
        runId: "run-1",
        level: "info",
        step: "turkish_news",
        message: "No payload",
        payload: null,
      });
    });
  });

  describe("NewsletterApplicationService", () => {
    function createPorts() {
      const repository: NewsletterRepositoryPort = {
        latestDocument: vi.fn(async () => ({ id: "latest" } as any)),
        listDocuments: vi.fn(async () => ({ items: [], total: 0 })),
        getDocument: vi.fn(async () => ({ id: "doc-1" } as any)),
        findPublishingContextForArticle: vi.fn(async () => null),
        listVersions: vi.fn(async () => ({ items: [], total: 0 })),
        saveDraft: vi.fn(async () => ({ id: "saved" } as any)),
        refineWithChatbot: vi.fn(async () => ({ id: "refined" } as any)),
        authorize: vi.fn(async () => ({ id: "auth" } as any)),
        approveNewsItem: vi.fn(async () => ({ id: "approved" } as any)),
        postDocumentToX: vi.fn(async () => ({ id: "posted" } as any)),
        markManualPosted: vi.fn(async () => ({ id: "manual" } as any)),
        markDeleted: vi.fn(async () => ({ id: "deleted" } as any)),
        rollbackToVersion: vi.fn(async () => ({ id: "rolled" } as any)),
        upsertPipelineDraft: vi.fn(async () => ({ id: "upserted" } as any)),
        findDocumentByDailyPostId: vi.fn(async () => ({ id: "daily" } as any)),
      };
      const variantGateway: NewsletterArticleVariantPort = {
        findArticlesByIds: vi.fn(async () => []),
        upsertTurkishVariant: vi.fn(async () => {}),
      };
      const runLogGateway: NewsletterRunLogPort = {
        runExists: vi.fn(async () => false),
        appendLog: vi.fn(async () => {}),
      };
      return { repository, variantGateway, runLogGateway };
    }

    it("delegates pass-through methods and validates ObjectId for approveNewsItem & findPublishingContextForArticle", async () => {
      vi.resetModules();
      const generateArticleVariant = vi.fn();
      vi.doMock("../src/services/articleVariants.js", () => ({ generateArticleVariant }));

      const { NewsletterApplicationService } = await import("../src/services/newsletter/service.js");
      const { repository, variantGateway, runLogGateway } = createPorts();
      const service = new NewsletterApplicationService(repository, variantGateway, runLogGateway);

      await expect(service.latestDocument()).resolves.toEqual({ id: "latest" });
      await expect(service.listDocuments("draft", 5, 1, "created_at", "asc")).resolves.toEqual({ items: [], total: 0 });
      await expect(service.getDocument("doc-1")).resolves.toEqual({ id: "doc-1" });
      await expect(service.listVersions({ documentId: "doc-1" })).resolves.toEqual({ items: [], total: 0 });
      await expect(
        service.saveDraft({
          documentId: "doc-1",
          collectionId: "c1",
          language: "en",
          headline: "H",
          contentMarkdown: "M",
          contentText: "T",
          tone: "neutral",
          contextLevel: "standard",
        }),
      ).resolves.toEqual({ id: "saved" });
      await expect(
        service.refineWithChatbot({
          documentId: "doc-1",
          collectionId: "c1",
          sourceLanguage: "en",
          targetLanguage: "tr",
          tone: "neutral",
          contextLevel: "standard",
        }),
      ).resolves.toEqual({ id: "refined" });
      await expect(service.authorize("doc-1", "ok")).resolves.toEqual({ id: "auth" });
      await expect(service.postDocumentToX({ documentId: "doc-1", collectionId: "c1", language: "tr" })).resolves.toEqual({
        id: "posted",
      });
      await expect(service.markManualPosted("doc-1")).resolves.toEqual({ id: "manual" });
      await expect(service.markDeleted("doc-1")).resolves.toEqual({ id: "deleted" });
      await expect(service.rollbackToVersion({ documentId: "doc-1", versionId: "v1" })).resolves.toEqual({
        id: "rolled",
      });
      await expect(
        service.upsertPipelineDraft({
          runId: "r1",
          postDate: "2026-10-01",
          dailyPostId: "d1",
          outputLanguage: "en",
          headline: "H",
          contentMarkdown: "M",
          contentText: "T",
          selectedNews: [],
        }),
      ).resolves.toEqual({ id: "upserted" });
      await expect(service.findDocumentByDailyPostId("d1")).resolves.toEqual({ id: "daily" });

      const validId = "0000000000000000000000aa";
      await service.findPublishingContextForArticle(`  ${validId}  `, " TR ");
      expect(repository.findPublishingContextForArticle).toHaveBeenCalledWith(validId, "tr");

      await expect(
        service.approveNewsItem({
          documentId: "doc-1",
          collectionId: "c1",
          articleId: "bad-id",
          approved: true,
        }),
      ).rejects.toThrow("articleId must be a valid MongoDB ObjectId");

      await expect(
        service.approveNewsItem({
          documentId: "doc-1",
          collectionId: "c1",
          articleId: validId,
          approved: true,
        }),
      ).resolves.toEqual({ id: "approved" });
    });

    it("normalizes approveConvertToTurkish defaults, filters invalid ObjectIds, and caps error summaries at 20", async () => {
      vi.resetModules();
      const generateArticleVariant = vi.fn(async () => ({
        output: { title: "TR", summary: "Ozet" },
        provider: "mock",
        request: {},
        response: {},
      }));
      vi.doMock("../src/services/articleVariants.js", () => ({ generateArticleVariant }));

      const { NewsletterApplicationService } = await import("../src/services/newsletter/service.js");
      const { repository, variantGateway, runLogGateway } = createPorts();

      const validIds = Array.from({ length: 22 }, (_, i) => `${i + 1}`.padStart(24, "0"));
      (repository.refineWithChatbot as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: "doc-1",
        pipeline_run_id: "run-22",
        newsletter: {
          news_collections: [
            {
              collection_id: "c1",
              news: [{ article_id: "not-hex" }, ...validIds.map((id) => ({ article_id: id }))],
            },
          ],
        },
      });
      (variantGateway.findArticlesByIds as ReturnType<typeof vi.fn>).mockResolvedValue(
        validIds.map((id) => makeArticle(id)),
      );
      (variantGateway.upsertTurkishVariant as ReturnType<typeof vi.fn>).mockRejectedValue("non-error failure");
      (runLogGateway.runExists as ReturnType<typeof vi.fn>).mockResolvedValue(true);

      const onRunCompleted = vi.fn(async () => {});
      const service = new NewsletterApplicationService(repository, variantGateway, runLogGateway);

      const result = await service.approveConvertToTurkish({
        documentId: "doc-1",
        collectionId: " c1 ",
        tone: "   ",
        contextLevel: "   ",
        sourceLanguage: "   ",
        articleLimit: -5,
        onRunCompleted,
      });

      expect(repository.refineWithChatbot).toHaveBeenCalledWith({
        documentId: "doc-1",
        collectionId: "c1",
        sourceLanguage: "en",
        targetLanguage: "tr",
        tone: "playful",
        contextLevel: "turkish,standard,automotive,ev",
        userInstruction: undefined,
      });
      expect(variantGateway.findArticlesByIds).toHaveBeenCalledWith(validIds);
      expect(result.turkishNews.processed).toBe(22);
      expect(result.turkishNews.upserted).toBe(0);
      expect(result.turkishNews.errors).toHaveLength(20);
      expect(result.turkishNews.errors[0]).toBe("non-error failure");
      expect(runLogGateway.appendLog).toHaveBeenLastCalledWith(
        expect.objectContaining({
          runId: "run-22",
          level: "warning",
          message: "Approve & convert to Turkish completed",
          payload: { upserted: 0, errorsCount: 22 },
        }),
      );
      expect(onRunCompleted).toHaveBeenCalledWith("run-22");
    });

    it("skips run logs and onRunCompleted when pipeline_run_id is missing", async () => {
      vi.resetModules();
      const generateArticleVariant = vi.fn();
      vi.doMock("../src/services/articleVariants.js", () => ({ generateArticleVariant }));

      const { NewsletterApplicationService } = await import("../src/services/newsletter/service.js");
      const { repository, variantGateway, runLogGateway } = createPorts();

      (repository.refineWithChatbot as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: "doc-no-run",
        pipeline_run_id: "",
        newsletter: { news_collections: [] },
      });
      const onRunCompleted = vi.fn(async () => {});
      const service = new NewsletterApplicationService(repository, variantGateway, runLogGateway);

      const result = await service.approveConvertToTurkish({
        documentId: "doc-no-run",
        collectionId: "c-missing",
        tone: "neutral",
        contextLevel: "standard",
        onRunCompleted,
      });

      expect(result.turkishNews).toEqual({
        language: "tr",
        processed: 0,
        upserted: 0,
        errors: [],
      });
      expect(runLogGateway.runExists).not.toHaveBeenCalled();
      expect(runLogGateway.appendLog).not.toHaveBeenCalled();
      expect(onRunCompleted).not.toHaveBeenCalled();
    });
  });
});
