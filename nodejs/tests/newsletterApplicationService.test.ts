import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NewsletterArticleVariantPort, NewsletterRepositoryPort, NewsletterRunLogPort } from "../src/services/newsletter/ports.js";
import { NewsletterApplicationService } from "../src/services/newsletter/service.js";

const { generateArticleVariantMock } = vi.hoisted(() => ({
  generateArticleVariantMock: vi.fn(),
}));

vi.mock("../src/services/articleVariants.js", () => ({
  generateArticleVariant: generateArticleVariantMock,
}));

function createRepositoryMock(): NewsletterRepositoryPort {
  return {
    latestDocument: vi.fn(async () => null),
    listDocuments: vi.fn(async () => ({ items: [], total: 0 })),
    getDocument: vi.fn(async () => null),
    findPublishingContextForArticle: vi.fn(async () => null),
    listVersions: vi.fn(async () => ({ items: [], total: 0 })),
    saveDraft: vi.fn(async () => ({} as any)),
    refineWithChatbot: vi.fn(async () => ({} as any)),
    authorize: vi.fn(async () => ({} as any)),
    approveNewsItem: vi.fn(async () => ({} as any)),
    postDocumentToX: vi.fn(async () => ({} as any)),
    markManualPosted: vi.fn(async () => ({} as any)),
    markDeleted: vi.fn(async () => ({} as any)),
    rollbackToVersion: vi.fn(async () => ({} as any)),
    upsertPipelineDraft: vi.fn(async () => ({} as any)),
    findDocumentByDailyPostId: vi.fn(async () => null),
  };
}

function createVariantMock(): NewsletterArticleVariantPort {
  return {
    findArticlesByIds: vi.fn(async () => []),
    upsertTurkishVariant: vi.fn(async () => {}),
  };
}

function createRunLogMock(): NewsletterRunLogPort {
  return {
    runExists: vi.fn(async () => false),
    appendLog: vi.fn(async () => {}),
  };
}

describe("NewsletterApplicationService", () => {
  const article101 = "000000000000000000000065";
  const article102 = "000000000000000000000066";
  const article201 = "0000000000000000000000c9";
  const article202 = "0000000000000000000000ca";

  beforeEach(() => {
    generateArticleVariantMock.mockReset();
  });

  it("runs approve-convert workflow and upserts Turkish variants", async () => {
    const repository = createRepositoryMock();
    const variantGateway = createVariantMock();
    const runLog = createRunLogMock();

    const refined = {
      id: "doc-1",
      pipeline_run_id: "run-1",
      newsletter: {
        news_collections: [
          {
            collection_id: "collection-1",
            news: [{ article_id: article101 }, { article_id: article102 }],
          },
        ],
      },
    } as any;

    (repository.refineWithChatbot as any).mockResolvedValue(refined);
    (variantGateway.findArticlesByIds as any).mockResolvedValue([
      { id: article101, language: "en" },
    ]);
    (runLog.runExists as any).mockResolvedValue(true);
    generateArticleVariantMock.mockResolvedValue({
      output: { title: "TR Baslik", summary: "TR Ozet" },
      provider: "mock-provider",
      request: { a: 1 },
      response: { b: 2 },
    });

    const onRunCompleted = vi.fn(async () => {});
    const service = new NewsletterApplicationService(repository, variantGateway, runLog);
    const result = await service.approveConvertToTurkish({
      documentId: "doc-1",
      collectionId: "collection-1",
      tone: "playful",
      contextLevel: "turkish,standard,automotive,ev",
      sourceLanguage: "en",
      articleLimit: 1,
      onRunCompleted,
    });

    expect(repository.authorize).toHaveBeenCalledWith("doc-1", "approve_convert_tr", {
      collectionId: "collection-1",
      language: "en",
    });
    expect(repository.refineWithChatbot).toHaveBeenCalledWith({
      documentId: "doc-1",
      collectionId: "collection-1",
      sourceLanguage: "en",
      targetLanguage: "tr",
      tone: "playful",
      contextLevel: "turkish,standard,automotive,ev",
      userInstruction: undefined,
    });
    expect(variantGateway.findArticlesByIds).toHaveBeenCalledWith([article101]);
    expect(variantGateway.upsertTurkishVariant).toHaveBeenCalledTimes(1);
    expect(runLog.appendLog).toHaveBeenCalled();
    expect(onRunCompleted).toHaveBeenCalledWith("run-1");
    expect(result.turkishNews.processed).toBe(1);
    expect(result.turkishNews.upserted).toBe(1);
    expect(result.turkishNews.errors).toEqual([]);
  });

  it("fails when collectionId is missing", async () => {
    const service = new NewsletterApplicationService(createRepositoryMock(), createVariantMock(), createRunLogMock());
    await expect(
      service.approveConvertToTurkish({
        documentId: "doc-1",
        collectionId: "   ",
        tone: "playful",
        contextLevel: "standard",
      }),
    ).rejects.toThrow("collectionId is required");
  });

  it("resolves a Turkish article to its latest newsletter publishing context", async () => {
    const repository = createRepositoryMock() as NewsletterRepositoryPort & {
      findPublishingContextForArticle: ReturnType<typeof vi.fn>;
    };
    repository.findPublishingContextForArticle = vi.fn(async () => ({
      documentId: "doc-1",
      collectionId: "collection-1",
      articleId: article101,
      language: "tr",
      postDate: "2026-08-11",
      documentStatus: "draft",
      approvalStatus: "pending",
      xPostStatus: "not_posted",
      postedNewsId: null,
      title: "Turkish article",
      summary: "Grounded summary",
    }));
    const service = new NewsletterApplicationService(repository, createVariantMock(), createRunLogMock());

    await expect(service.findPublishingContextForArticle(article101, "tr")).resolves.toMatchObject({
      documentId: "doc-1",
      collectionId: "collection-1",
      articleId: article101,
      language: "tr",
    });
    expect(repository.findPublishingContextForArticle).toHaveBeenCalledWith(article101, "tr");
    await expect(service.findPublishingContextForArticle("not-an-object-id", "tr"))
      .rejects.toThrow(/valid MongoDB ObjectId/i);
    await expect(service.findPublishingContextForArticle(article101, "en"))
      .rejects.toThrow(/Turkish/i);
  });

  it("returns partial errors when one article conversion fails", async () => {
    const repository = createRepositoryMock();
    const variantGateway = createVariantMock();
    const runLog = createRunLogMock();

    (repository.refineWithChatbot as any).mockResolvedValue({
      id: "doc-2",
      pipeline_run_id: "run-2",
      newsletter: {
        news_collections: [
          {
            collection_id: "collection-2",
            news: [{ article_id: article201 }, { article_id: article202 }],
          },
        ],
      },
    });
    (variantGateway.findArticlesByIds as any).mockResolvedValue([
      { id: article201, language: "en" },
      { id: article202, language: "en" },
    ]);
    (runLog.runExists as any).mockResolvedValue(false);

    generateArticleVariantMock
      .mockRejectedValueOnce(new Error("variant generation failed"))
      .mockResolvedValueOnce({
        output: { title: "TR2 Baslik", summary: "TR2 Ozet" },
        provider: "mock-provider",
        request: {},
        response: {},
      });

    const onRunCompleted = vi.fn(async () => {});
    const service = new NewsletterApplicationService(repository, variantGateway, runLog);
    const result = await service.approveConvertToTurkish({
      documentId: "doc-2",
      collectionId: "collection-2",
      tone: "neutral",
      contextLevel: "standard",
      sourceLanguage: "en",
      onRunCompleted,
    });

    expect(result.turkishNews.processed).toBe(2);
    expect(result.turkishNews.upserted).toBe(1);
    expect(result.turkishNews.errors).toEqual(["variant generation failed"]);
    expect(runLog.appendLog).not.toHaveBeenCalled();
    expect(onRunCompleted).not.toHaveBeenCalled();
  });
});
