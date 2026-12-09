import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NewsletterDocument } from "../src/types/domain.js";
import { XPublishError } from "../src/services/xPublishError.js";

const ENV_SNAPSHOT = { ...process.env };
const MOCKED_MODULES = [
  "../src/infrastructure/mongodb/models.js",
  "../src/services/newsletterRefine.js",
  "../src/services/articleVariants.js",
  "../src/services/xPublisher.js",
] as const;

function makeRecord(overrides: Partial<{
  _id: string;
  postDate: string;
  dailyPostId: string | null;
  pipelineRunId: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  document: NewsletterDocument | null;
}> = {}) {
  const createdAt = overrides.createdAt ?? new Date("2026-10-01T08:00:00.000Z");
  const updatedAt = overrides.updatedAt ?? new Date("2026-10-01T09:00:00.000Z");
  const baseDoc: NewsletterDocument = {
    id: overrides._id ?? "doc-1",
    post_date: overrides.postDate ?? "2026-10-01",
    daily_post_id: overrides.dailyPostId ?? "daily-1",
    pipeline_run_id: overrides.pipelineRunId ?? "run-1",
    status: (overrides.status as NewsletterDocument["status"]) ?? "draft",
    created_at: createdAt.toISOString(),
    updated_at: updatedAt.toISOString(),
    newsletter: {
      newsletter_id: "newsletter-2026-10-01",
      news_collections: [
        {
          collection_id: "collection-1",
          citation_catalog: [
            {
              citation_id: "A1",
              article_id: "000000000000000000000001",
              url: "https://example.com/a1",
              title: "Solid state battery news",
            },
          ],
          news: [
            {
              article_id: "000000000000000000000001",
              citation_id: "A1",
              title: "Solid state battery news",
              url: "https://example.com/a1",
              summary: "Summary 1",
              topic: "BATTERY",
              language: "en",
              published_at: null,
              approval_status: "pending",
              x_post_status: "not_posted",
            },
          ],
          language_variants: [
            {
              language: "en",
              headline: "Daily EV Briefing",
              content_markdown: "Battery update [A1]",
              content_text: "Battery update [A1]",
              tone: "neutral",
              context_level: "standard",
              post_status: "preauth",
              approved_at: null,
              posted_at: null,
              updated_at: updatedAt.toISOString(),
            },
          ],
        },
      ],
    },
    x_publish: {
      posted: false,
      tweet_id: null,
      url: null,
      posted_at: null,
      dedupe_key: null,
      correlation_id: null,
    },
    versions: [],
    audit: [],
  };

  return {
    _id: overrides._id ?? "doc-1",
    postDate: overrides.postDate ?? "2026-10-01",
    dailyPostId: overrides.dailyPostId === undefined ? "daily-1" : overrides.dailyPostId,
    pipelineRunId: overrides.pipelineRunId === undefined ? "run-1" : overrides.pipelineRunId,
    status: overrides.status ?? "draft",
    createdAt,
    updatedAt,
    document: overrides.document === undefined ? baseDoc : overrides.document,
  };
}

function makeQuery(value: unknown) {
  const chain: Record<string, unknown> = {
    sort: vi.fn(() => chain),
    skip: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    select: vi.fn(() => chain),
    lean: vi.fn(async () => value),
  };
  return chain;
}

async function loadNewsletterStoreHarness() {
  vi.resetModules();

  const createdUpdatedAt = new Date("2026-10-01T10:00:00.000Z");
  const updatedUpdatedAt = new Date("2026-10-01T11:00:00.000Z");

  const NewsletterDocumentModel = {
    find: vi.fn(() => makeQuery([])),
    countDocuments: vi.fn(async () => 0),
    findById: vi.fn(() => makeQuery(null)),
    findOne: vi.fn(() => makeQuery(null)),
    create: vi.fn(async (payload: Record<string, unknown>) => ({
      ...payload,
      get: (key: string) => (key === "updatedAt" ? createdUpdatedAt : payload[key]),
    })),
    findOneAndUpdate: vi.fn(() => makeQuery({ updatedAt: updatedUpdatedAt })),
  };

  const ArticleModel = {
    find: vi.fn(() => makeQuery([])),
    updateOne: vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 })),
  };

  const refineNewsletterVariant = vi.fn(async () => ({
    headline: "Refined TR Baslik",
    contentMarkdown: "Refined markdown [A1]",
    contentText: "Refined text [A1]",
    provider: "mock-refine-provider",
    promptSnapshot: {},
  }));

  const generateArticleVariant = vi.fn(async () => ({
    output: { title: "TR Haber Basligi", summary: "TR Haber Ozeti" },
    provider: "mock-article-provider",
    request: { prompt: "x" },
    response: { text: "y" },
  }));

  const buildXPostText = vi.fn(
    (headline: string, contentText: string, language: string) => `[${language}] ${headline}: ${contentText}`,
  );
  const postToX = vi.fn(async () => ({
    tweetId: "tweet-999",
    url: "https://example.com/status/tweet-999",
    postedAt: "2026-10-01T12:00:00.000Z",
  }));

  vi.doMock("../src/infrastructure/mongodb/models.js", () => ({
    ArticleModel,
    NewsletterDocumentModel,
  }));
  vi.doMock("../src/services/newsletterRefine.js", () => ({
    refineNewsletterVariant,
  }));
  vi.doMock("../src/services/articleVariants.js", () => ({
    generateArticleVariant,
  }));
  vi.doMock("../src/services/xPublisher.js", () => ({
    buildXPostText,
    postToX,
    XPublishError,
  }));

  const mod = await import("../src/services/newsletterStore.js");
  return {
    NewsletterStore: mod.NewsletterStore,
    NewsletterDocumentError: mod.NewsletterDocumentError,
    newsletterStore: mod.newsletterStore,
    NewsletterDocumentModel,
    ArticleModel,
    refineNewsletterVariant,
    generateArticleVariant,
    buildXPostText,
    postToX,
    createdUpdatedAt,
    updatedUpdatedAt,
  };
}

describe("NewsletterStore coverage", () => {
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

  it("returns the singleton instance from newsletterStore()", async () => {
    const { newsletterStore, NewsletterStore } = await loadNewsletterStoreHarness();
    const first = newsletterStore();
    const second = newsletterStore();
    expect(first).toBeInstanceOf(NewsletterStore);
    expect(second).toBe(first);
  });

  it("lists documents with sorting, filtering, fallback dates, and filters out invalid records", async () => {
    const { NewsletterStore, NewsletterDocumentModel } = await loadNewsletterStoreHarness();
    const valid = makeRecord({ _id: "doc-valid", status: "authorized" });
    const invalid = { _id: "doc-bad", document: "not-an-object" };
    const noDates = {
      _id: "doc-nodate",
      postDate: "",
      dailyPostId: "",
      pipelineRunId: "",
      status: "",
      document: {
        ...makeRecord().document!,
        post_date: "2026-10-02",
        daily_post_id: "daily-2",
        pipeline_run_id: "run-2",
        status: "draft",
      },
    };
    const query = makeQuery([valid, invalid, noDates]);
    NewsletterDocumentModel.find.mockReturnValue(query);
    NewsletterDocumentModel.countDocuments.mockResolvedValue(3);

    const store = new NewsletterStore();
    const res1 = await store.listDocuments("authorized", 10, 5, "post_date", "asc");
    expect(NewsletterDocumentModel.find).toHaveBeenCalledWith({ status: "authorized" });
    expect(query.sort).toHaveBeenCalledWith({ postDate: 1, updatedAt: -1, _id: 1 });
    expect(query.skip).toHaveBeenCalledWith(5);
    expect(query.limit).toHaveBeenCalledWith(10);
    expect(res1.total).toBe(3);
    expect(res1.items).toHaveLength(2);
    expect(res1.items[0].id).toBe("doc-valid");
    expect(res1.items[1].post_date).toBe("2026-10-02");

    const queryCreated = makeQuery([]);
    NewsletterDocumentModel.find.mockReturnValue(queryCreated);
    await store.listDocuments(undefined, 20, 0, "created_at", "asc");
    expect(NewsletterDocumentModel.find).toHaveBeenCalledWith({});
    expect(queryCreated.sort).toHaveBeenCalledWith({ createdAt: 1, _id: 1 });

    const latestEmpty = makeQuery([]);
    NewsletterDocumentModel.find.mockReturnValue(latestEmpty);
    await expect(store.latestDocument()).resolves.toBeNull();
  });

  it("resolves publishing context for article and handles missing or unmatched articles", async () => {
    const { NewsletterStore, NewsletterDocumentModel } = await loadNewsletterStoreHarness();
    const store = new NewsletterStore();

    NewsletterDocumentModel.findOne.mockReturnValue(makeQuery(null));
    await expect(store.findPublishingContextForArticle("000000000000000000000001", "tr")).resolves.toBeNull();

    const rec = makeRecord();
    rec.document!.newsletter.news_collections[0].news = [
      {
        article_id: "000000000000000000000002",
        title: "Other",
        summary: "Other summary",
        approval_status: "approved",
        x_post_status: "posted",
        posted_news_id: "pn-2",
      },
    ];
    NewsletterDocumentModel.findOne.mockReturnValue(makeQuery(rec));
    await expect(store.findPublishingContextForArticle("000000000000000000000001", "tr")).resolves.toBeNull();

    const ctx = await store.findPublishingContextForArticle("000000000000000000000002", "tr");
    expect(ctx).toEqual({
      documentId: "doc-1",
      collectionId: "collection-1",
      articleId: "000000000000000000000002",
      language: "tr",
      postDate: "2026-10-01",
      documentStatus: "draft",
      approvalStatus: "approved",
      xPostStatus: "posted",
      postedNewsId: "pn-2",
      title: "Other",
      summary: "Other summary",
    });

    NewsletterDocumentModel.findOne.mockReturnValue(makeQuery(rec));
    const foundByDaily = await store.findDocumentByDailyPostId("daily-1");
    expect(foundByDaily?.id).toBe("doc-1");
  });

  it("upserts a new pipeline draft, derives citation catalog, and normalizes unsupported output language to en", async () => {
    const { NewsletterStore, NewsletterDocumentModel } = await loadNewsletterStoreHarness();
    NewsletterDocumentModel.findOne.mockReturnValue(makeQuery(null));
    const store = new NewsletterStore();

    const doc = await store.upsertPipelineDraft({
      runId: "run-99",
      postDate: "2026-10-05",
      dailyPostId: "daily-99",
      outputLanguage: "de",
      headline: "EV Roundup",
      contentMarkdown: "Story [A1]",
      contentText: "Story [A1]",
      selectedNews: [
        {
          article_id: "000000000000000000000001",
          citation_id: "invalid",
          title: "EV Article",
          url: "https://example.com/ev",
          summary: "Sum",
          x_post_status: "bogus",
        },
      ],
    });

    expect(NewsletterDocumentModel.create).toHaveBeenCalledTimes(1);
    expect(doc.status).toBe("draft");
    expect(doc.newsletter.news_collections[0].citation_catalog?.[0].citation_id).toBe("A1");
    expect(doc.newsletter.news_collections[0].news[0].x_post_status).toBe("not_posted");
    expect(doc.newsletter.news_collections[0].language_variants[0]).toMatchObject({
      language: "en",
      post_status: "preauth",
    });
    expect(doc.versions).toHaveLength(1);
    expect(doc.audit[0].action).toBe("draft_persisted_from_pipeline");
  });

  it("preserves prior article approval/x-post fields when upserting over an existing document and handles concurrency errors", async () => {
    const { NewsletterStore, NewsletterDocumentModel, NewsletterDocumentError } = await loadNewsletterStoreHarness();
    const existing = makeRecord({ postDate: "2026-10-01" });
    existing.document!.newsletter.news_collections = [
      {
        collection_id: "collection-2026-10-01",
        news: [
          {
            article_id: "000000000000000000000001",
            citation_id: "A1",
            title: "Old",
            url: "https://example.com/a1",
            summary: "Old",
            approval_status: "approved",
            approved_at: "2026-10-01T07:00:00.000Z",
            approved_by: "editor",
            x_post_status: "posted",
            posted_news_id: "pn-1",
          },
        ],
        language_variants: [],
      },
    ];
    NewsletterDocumentModel.findOne.mockReturnValue(makeQuery(existing));
    const store = new NewsletterStore();

    const updated = await store.upsertPipelineDraft({
      runId: "run-2",
      postDate: "2026-10-01",
      dailyPostId: "daily-updated",
      outputLanguage: "tr",
      headline: "Baslik",
      contentMarkdown: "Icerik [A1]",
      contentText: "Icerik [A1]",
      selectedNews: [
        {
          article_id: "000000000000000000000001",
          citation_id: "A1",
          title: "New",
          url: "https://example.com/a1",
          summary: "New",
        },
      ],
      citationCatalog: [
        { citation_id: "A1", article_id: "000000000000000000000001", url: "https://example.com/a1", title: "New" },
      ],
    });

    expect(NewsletterDocumentModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(updated.daily_post_id).toBe("daily-updated");
    expect(updated.newsletter.news_collections[0].news[0]).toMatchObject({
      approval_status: "approved",
      approved_by: "editor",
      x_post_status: "posted",
      posted_news_id: "pn-1",
    });

    // Concurrency on create (E11000) and non-11000 rethrow
    NewsletterDocumentModel.findOne.mockReturnValue(makeQuery(null));
    NewsletterDocumentModel.create.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: 11000 }));
    await expect(
      store.upsertPipelineDraft({
        runId: "r",
        postDate: "2026-10-06",
        dailyPostId: "d",
        outputLanguage: "en",
        headline: "h",
        contentMarkdown: "m",
        contentText: "t",
        selectedNews: [],
      }),
    ).rejects.toThrow(NewsletterDocumentError);

    NewsletterDocumentModel.create.mockRejectedValueOnce(new Error("boom"));
    await expect(
      store.upsertPipelineDraft({
        runId: "r",
        postDate: "2026-10-06",
        dailyPostId: "d",
        outputLanguage: "en",
        headline: "h",
        contentMarkdown: "m",
        contentText: "t",
        selectedNews: [],
      }),
    ).rejects.toThrow("boom");

    // Optimistic lock failure on findOneAndUpdate
    NewsletterDocumentModel.findOne.mockReturnValue(makeQuery(existing));
    NewsletterDocumentModel.findOneAndUpdate.mockReturnValue(makeQuery(null));
    await expect(
      store.upsertPipelineDraft({
        runId: "r",
        postDate: "2026-10-01",
        dailyPostId: "d",
        outputLanguage: "en",
        headline: "h",
        contentMarkdown: "m",
        contentText: "t",
        selectedNews: [],
      }),
    ).rejects.toThrow(/changed concurrently/i);
  });

  it("saves drafts, validates URL compatibility citations, scrubs sensitive keys, and caps versions at 500", async () => {
    const { NewsletterStore, NewsletterDocumentModel, NewsletterDocumentError } = await loadNewsletterStoreHarness();
    const store = new NewsletterStore();

    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(null));
    await expect(
      store.saveDraft({
        documentId: "missing",
        collectionId: "collection-1",
        language: "en",
        headline: "H",
        contentMarkdown: "M",
        contentText: "T",
        tone: "neutral",
        contextLevel: "standard",
      }),
    ).rejects.toThrow("Newsletter document not found");

    const postedRec = makeRecord({ status: "posted" });
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(postedRec));
    await expect(
      store.saveDraft({
        documentId: "doc-1",
        collectionId: "collection-1",
        language: "en",
        headline: "H",
        contentMarkdown: "M",
        contentText: "T",
        tone: "neutral",
        contextLevel: "standard",
      }),
    ).rejects.toThrow(/cannot be edited/);

    const draftRec = makeRecord({ status: "draft" });
    // Include a sensitive key on the document to exercise scrubSecretsInDocument
    (draftRec.document as unknown as Record<string, unknown>).extra_meta = { api_key: "placeholder-value" };
    // Pre-seed 500 versions to test cap trimming
    draftRec.document!.versions = Array.from({ length: 500 }, (_, i) => ({
      version_id: `v-${i}`,
      at: `2026-10-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
      collection_id: "collection-1",
      language: "en",
    }));
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(draftRec));

    await expect(
      store.saveDraft({
        documentId: "doc-1",
        collectionId: "missing-col",
        language: "en",
        headline: "H",
        contentMarkdown: "M",
        contentText: "T",
        tone: "neutral",
        contextLevel: "standard",
      }),
    ).rejects.toThrow(NewsletterDocumentError);

    await expect(
      store.saveDraft({
        documentId: "doc-1",
        collectionId: "collection-1",
        language: "fr",
        headline: "H",
        contentMarkdown: "M",
        contentText: "T",
        tone: "neutral",
        contextLevel: "standard",
      }),
    ).rejects.toThrow(/only en and tr/);

    // No explicit [A1] token, URL compatibility mode infers A1 from url in markdown
    const saved = await store.saveDraft({
      documentId: "doc-1",
      collectionId: "collection-1",
      language: "tr",
      headline: "  TR Baslik  ",
      contentMarkdown: "Read https://example.com/a1 for details",
      contentText: "Plain text",
      tone: "PLAYFUL",
      contextLevel: "DEEP",
      note: "manual edit",
    });

    const trVariant = saved.newsletter.news_collections[0].language_variants.find((v) => v.language === "tr");
    expect(trVariant?.post_status).toBe("draft");
    expect(trVariant?.tone).toBe("playful");
    expect(trVariant?.context_level).toBe("deep");
    expect(trVariant?.citation_validation?.valid).toBe(true);
    expect(trVariant?.citation_validation?.referenced_citations).toEqual(["A1"]);
    expect(saved.versions).toHaveLength(500);
    expect((saved as unknown as Record<string, { api_key: string }>).extra_meta.api_key).toBe("[REDACTED]");
  });

  it("refines with chatbot across legacy collections, Turkish article variant enrichment, and best-effort fallbacks", async () => {
    const {
      NewsletterStore,
      NewsletterDocumentModel,
      ArticleModel,
      refineNewsletterVariant,
      generateArticleVariant,
    } = await loadNewsletterStoreHarness();
    const store = new NewsletterStore();

    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(null));
    await expect(
      store.refineWithChatbot({
        documentId: "doc-1",
        collectionId: "collection-1",
        sourceLanguage: "en",
        targetLanguage: "tr",
        tone: "neutral",
        contextLevel: "standard",
      }),
    ).rejects.toThrow("Newsletter document not found");

    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(makeRecord({ status: "deleted" })));
    await expect(
      store.refineWithChatbot({
        documentId: "doc-1",
        collectionId: "collection-1",
        sourceLanguage: "en",
        targetLanguage: "tr",
        tone: "neutral",
        contextLevel: "standard",
      }),
    ).rejects.toThrow(/cannot be refined/);

    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(makeRecord({ status: "draft" })));
    await expect(
      store.refineWithChatbot({
        documentId: "doc-1",
        collectionId: "no-col",
        sourceLanguage: "en",
        targetLanguage: "tr",
        tone: "neutral",
        contextLevel: "standard",
      }),
    ).rejects.toThrow("Collection not found: no-col");

    await expect(
      store.refineWithChatbot({
        documentId: "doc-1",
        collectionId: "collection-1",
        sourceLanguage: "es",
        targetLanguage: "tr",
        tone: "neutral",
        contextLevel: "standard",
      }),
    ).rejects.toThrow(/only en and tr/);

    // Empty variants without legacy fields throws
    const emptyVariantsRec = makeRecord({ status: "draft" });
    emptyVariantsRec.document!.newsletter.news_collections[0].language_variants = [];
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(emptyVariantsRec));
    await expect(
      store.refineWithChatbot({
        documentId: "doc-1",
        collectionId: "collection-1",
        sourceLanguage: "en",
        targetLanguage: "tr",
        tone: "neutral",
        contextLevel: "standard",
      }),
    ).rejects.toThrow("Source language variant not found: en");

    // Legacy root fields + Turkish enrichment (1 existing TR, 1 missing generated + pushed, 1 missing fails best-effort)
    const legacyRec = makeRecord({ status: "draft" });
    const col = legacyRec.document!.newsletter.news_collections[0] as unknown as Record<string, unknown>;
    col.language_variants = [];
    col.content_markdown = "Legacy markdown [A1]";
    col.citation_catalog = [];
    col.news = [
      { article_id: "000000000000000000000001", citation_id: "A1", title: "EN1", url: "https://example.com/1", summary: "S1" },
      { article_id: "000000000000000000000002", citation_id: "A2", title: "EN2", url: "https://example.com/2", summary: "S2" },
      { article_id: "000000000000000000000003", citation_id: "A3", title: "EN3", url: "https://example.com/3", summary: "S3" },
    ];
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(legacyRec));

    ArticleModel.find
      .mockReturnValueOnce(
        makeQuery([
          { _id: "000000000000000000000001", variants: [{ language: "tr", title: "Existing TR1", summary: "TR1 Sum" }] },
        ]),
      )
      .mockReturnValueOnce(
        makeQuery([
          { _id: "000000000000000000000002", sourceId: "s1", title: "EN2", url: "https://example.com/2", normalizedUrl: "https://example.com/2", language: "en" },
          { _id: "000000000000000000000003", sourceId: "s1", title: "EN3", url: "https://example.com/3", normalizedUrl: "https://example.com/3", language: "en" },
        ]),
      );

    generateArticleVariant
      .mockResolvedValueOnce({
        output: { title: "Generated TR2", summary: "TR2 Sum" },
        provider: "mock-article-provider",
        request: { q: 1 },
        response: { a: 2 },
      })
      .mockRejectedValueOnce(new Error("llm error"));

    ArticleModel.updateOne
      .mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 })
      .mockResolvedValueOnce({ matchedCount: 1, modifiedCount: 1 });

    const refined = await store.refineWithChatbot({
      documentId: "doc-1",
      collectionId: "collection-1",
      sourceLanguage: "en",
      targetLanguage: "tr",
      tone: "playful",
      contextLevel: "standard",
      userInstruction: "Make it punchy",
    });

    expect(ArticleModel.updateOne).toHaveBeenCalledTimes(2);
    expect(refineNewsletterVariant).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceLanguage: "en",
        targetLanguage: "tr",
        sourceHeadline: "Daily EV Briefing",
        sourceArticles: [
          { citation_id: "A1", title: "Existing TR1", url: "https://example.com/1", summary: "TR1 Sum" },
          { citation_id: "A2", title: "Generated TR2", url: "https://example.com/2", summary: "TR2 Sum" },
          { citation_id: "A3", title: "EN3", url: "https://example.com/3", summary: "S3" },
        ],
      }),
    );
    expect(refined.versions?.[0]).toMatchObject({
      action: "chat_refine",
      language: "tr",
      post_status: "preauth",
    });
    expect(refined.audit[0].note).toContain("en->tr");
  });

  it("lists versions with filters, tie-break sorting, pagination, and rolls back to a version", async () => {
    const { NewsletterStore, NewsletterDocumentModel } = await loadNewsletterStoreHarness();
    const store = new NewsletterStore();

    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(null));
    await expect(store.listVersions({ documentId: "missing" })).rejects.toThrow("Newsletter document not found");

    const rec = makeRecord({ status: "authorized" });
    rec.document!.versions = [
      {
        version_id: "v-b",
        at: "2026-10-01T08:00:00.000Z",
        collection_id: "collection-1",
        language: "en",
        headline: "H-B",
        content_markdown: "M-B [A1]",
        content_text: "T-B [A1]",
        tone: "neutral",
        context_level: "standard",
      },
      {
        version_id: "v-a",
        at: "2026-10-01T08:00:00.000Z",
        collection_id: "collection-1",
        language: "en",
        headline: "H-A",
        content_markdown: "M-A [A1]",
        content_text: "T-A [A1]",
        tone: "playful",
        context_level: "deep",
      },
      {
        version_id: "v-tr",
        at: "2026-10-01T09:00:00.000Z",
        collection_id: "collection-2",
        language: "tr",
        headline: "H-TR",
        content_markdown: "M-TR",
        content_text: "T-TR",
      },
    ];
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(rec));

    const listed = await store.listVersions({
      documentId: "doc-1",
      collectionId: "collection-1",
      language: "EN",
      sortDir: "asc",
      offset: 0,
      limit: 1,
    });
    expect(listed.total).toBe(2);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0].version_id).toBe("v-a");

    await expect(store.rollbackToVersion({ documentId: "doc-1", versionId: "missing-v" })).rejects.toThrow(
      "Version not found: missing-v",
    );

    // Rollback to v-tr fails because collection-2 is not in news_collections
    await expect(store.rollbackToVersion({ documentId: "doc-1", versionId: "v-tr" })).rejects.toThrow(
      "Collection not found: collection-2",
    );

    const rolled = await store.rollbackToVersion({
      documentId: "doc-1",
      versionId: "v-a",
      note: "restore v-a",
    });
    expect(rolled.status).toBe("draft");
    expect(rolled.newsletter.news_collections[0].language_variants[0]).toMatchObject({
      headline: "H-A",
      post_status: "draft",
      tone: "playful",
    });
    expect(rolled.audit[0].action).toBe("rollback");

    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(makeRecord({ status: "posted" })));
    await expect(store.rollbackToVersion({ documentId: "doc-1", versionId: "v-a" })).rejects.toThrow(
      /Invalid transition for rollback/,
    );
  });

  it("authorizes variants, enforces citation readiness, handles posted variants, and validates targets", async () => {
    const { NewsletterStore, NewsletterDocumentModel } = await loadNewsletterStoreHarness();
    const store = new NewsletterStore();

    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(null));
    await expect(store.authorize("missing")).rejects.toThrow("Newsletter document not found");

    // Collection with no variants
    const noVarRec = makeRecord({ status: "draft" });
    noVarRec.document!.newsletter.news_collections[0].language_variants = [];
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(noVarRec));
    await expect(store.authorize("doc-1")).rejects.toThrow(/has no language variants/);

    // Collection with invalid citation variant only
    const badCitRec = makeRecord({ status: "draft" });
    badCitRec.document!.newsletter.news_collections[0].language_variants[0].content_markdown = "No citation";
    badCitRec.document!.newsletter.news_collections[0].language_variants[0].content_text = "No citation";
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(badCitRec));
    await expect(store.authorize("doc-1")).rejects.toThrow(/not citation-ready/);

    // Missing specific collection/language target
    const goodRec = makeRecord({ status: "draft" });
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(goodRec));
    await expect(store.authorize("doc-1", null, { collectionId: "collection-1", language: "tr" })).rejects.toThrow(
      "Language variant not found: collection-1/tr",
    );
    await expect(store.authorize("doc-1", null, { collectionId: "collection-other" })).rejects.toThrow(
      "No language variants found for authorization",
    );

    // Targeted variant fails citation validation when another variant made collection citation-ready
    const mixedRec = makeRecord({ status: "draft" });
    mixedRec.document!.newsletter.news_collections[0].language_variants.push({
      language: "tr",
      headline: "TR",
      content_markdown: "Missing ref [A99]",
      content_text: "Missing ref [A99]",
      tone: "neutral",
      context_level: "standard",
      updated_at: "2026-10-01T09:00:00.000Z",
    });
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(mixedRec));
    await expect(store.authorize("doc-1", null, { collectionId: "collection-1", language: "tr" })).rejects.toThrow(
      /Cannot authorize collection-1\/tr: missing=A1 orphan=A99/,
    );

    // Authorize specific valid en variant
    const authSpecific = await store.authorize("doc-1", "ship it", { collectionId: "collection-1", language: "en" });
    expect(authSpecific.status).toBe("authorized");
    expect(authSpecific.newsletter.news_collections[0].language_variants[0].post_status).toBe("authorized");
    expect(authSpecific.audit[0].note).toBe("ship it | collection-1/en");

    // Authorize all variants when all already posted -> citation_validation_checked audit
    const alreadyPostedVarRec = makeRecord({ status: "authorized" });
    alreadyPostedVarRec.document!.newsletter.news_collections[0].language_variants[0].post_status = "posted";
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(alreadyPostedVarRec));
    const checked = await store.authorize("doc-1");
    expect(checked.audit[0].action).toBe("citation_validation_checked");
  });

  it("handles markManualPosted and markDeleted idempotency, transitions, and guards", async () => {
    const { NewsletterStore, NewsletterDocumentModel } = await loadNewsletterStoreHarness();
    const store = new NewsletterStore();

    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(null));
    await expect(store.markManualPosted("missing")).rejects.toThrow("Newsletter document not found");
    await expect(store.markDeleted("missing")).rejects.toThrow("Newsletter document not found");

    // Idempotent manual_posted
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(makeRecord({ status: "manual_posted" })));
    const alreadyManual = await store.markManualPosted("doc-1");
    expect(alreadyManual.status).toBe("manual_posted");
    expect(NewsletterDocumentModel.findOneAndUpdate).not.toHaveBeenCalled();

    // Transition draft -> manual_posted
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(makeRecord({ status: "draft" })));
    const manual = await store.markManualPosted("doc-1", "done offline");
    expect(manual.status).toBe("manual_posted");
    expect(manual.audit[0].action).toBe("status:manual_posted");

    // Idempotent deleted
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(makeRecord({ status: "deleted" })));
    const alreadyDeleted = await store.markDeleted("doc-1");
    expect(alreadyDeleted.status).toBe("deleted");

    // Transition authorized -> deleted clears collections
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(makeRecord({ status: "authorized" })));
    const deleted = await store.markDeleted("doc-1", "cleanup");
    expect(deleted.status).toBe("deleted");
    expect(deleted.newsletter.news_collections).toEqual([]);
    expect(deleted.audit[0].action).toBe("status:deleted");
  });

  it("approves/revokes news items, updates x_post_status, and guards posted/deleted items", async () => {
    const { NewsletterStore, NewsletterDocumentModel } = await loadNewsletterStoreHarness();
    const store = new NewsletterStore();

    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(makeRecord({ status: "deleted" })));
    await expect(
      store.approveNewsItem({
        documentId: "doc-1",
        collectionId: "collection-1",
        articleId: "000000000000000000000001",
        approved: true,
      }),
    ).rejects.toThrow("Deleted newsletter items cannot be approved");

    const rec = makeRecord({ status: "draft" });
    rec.document!.newsletter.news_collections[0].news[0].x_post_status = "posted";
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(rec));

    await expect(
      store.approveNewsItem({
        documentId: "doc-1",
        collectionId: "missing-col",
        articleId: "000000000000000000000001",
        approved: true,
      }),
    ).rejects.toThrow("Collection not found: missing-col");

    await expect(
      store.approveNewsItem({
        documentId: "doc-1",
        collectionId: "collection-1",
        articleId: "000000000000000000000099",
        approved: true,
      }),
    ).rejects.toThrow("News item not found: 000000000000000000000099");

    await expect(
      store.approveNewsItem({
        documentId: "doc-1",
        collectionId: "collection-1",
        articleId: "000000000000000000000001",
        approved: false,
      }),
    ).rejects.toThrow("Posted news cannot be unapproved");

    rec.document!.newsletter.news_collections[0].news[0].x_post_status = "not_posted";
    const approvedDoc = await store.approveNewsItem({
      documentId: "doc-1",
      collectionId: "collection-1",
      articleId: "000000000000000000000001",
      approved: true,
      actor: "alice",
      note: "lgtm",
    });
    expect(approvedDoc.newsletter.news_collections[0].news[0]).toMatchObject({
      approval_status: "approved",
      approved_by: "alice",
    });
    expect(approvedDoc.audit[0].action).toBe("news:approved");

    // markNewsXPostStatus no-ops cleanly when not found, updates when found
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(null));
    await store.markNewsXPostStatus({
      documentId: "missing",
      collectionId: "collection-1",
      articleId: "000000000000000000000001",
      status: "posting",
    });
    expect(NewsletterDocumentModel.findOneAndUpdate).toHaveBeenCalledTimes(1);

    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(makeRecord()));
    await store.markNewsXPostStatus({
      documentId: "doc-1",
      collectionId: "collection-1",
      articleId: "000000000000000000000001",
      status: "posted",
      postedNewsId: "posted-55",
    });
    expect(NewsletterDocumentModel.findOneAndUpdate).toHaveBeenCalledTimes(2);
  });

  it("posts authorized documents to X, enforces idempotency/dedupe, and wraps XPublishError", async () => {
    const {
      NewsletterStore,
      NewsletterDocumentModel,
      NewsletterDocumentError,
      postToX,
      buildXPostText,
    } = await loadNewsletterStoreHarness();
    const store = new NewsletterStore();

    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(makeRecord({ status: "draft" })));
    await expect(
      store.postDocumentToX({ documentId: "doc-1", collectionId: "collection-1", language: "en" }),
    ).rejects.toThrow("Newsletter must be authorized before posting to X");

    // Variant still preauth even though doc status is authorized
    const preauthVarRec = makeRecord({ status: "authorized" });
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(preauthVarRec));
    await expect(
      store.postDocumentToX({ documentId: "doc-1", collectionId: "collection-1", language: "en" }),
    ).rejects.toThrow(/Language variant must be authorized/);

    // Successful publish
    const authRec = makeRecord({ status: "authorized" });
    authRec.document!.newsletter.news_collections[0].language_variants[0].post_status = "authorized";
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(authRec));

    const postedDoc = await store.postDocumentToX({
      documentId: "doc-1",
      collectionId: "collection-1",
      language: "en",
      note: "publish now",
    });
    expect(buildXPostText).toHaveBeenCalledWith("Daily EV Briefing", "Battery update [A1]", "en");
    expect(postToX).toHaveBeenCalledTimes(1);
    expect(postedDoc.status).toBe("posted");
    expect(postedDoc.x_publish.posted).toBe(true);
    expect(postedDoc.x_publish.tweet_id).toBe("tweet-999");

    // Idempotent repeat call with identical dedupe_key
    const postedRec = makeRecord({ status: "posted", document: postedDoc });
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(postedRec));
    const repeated = await store.postDocumentToX({
      documentId: "doc-1",
      collectionId: "collection-1",
      language: "en",
    });
    expect(repeated.x_publish.tweet_id).toBe("tweet-999");
    expect(postToX).toHaveBeenCalledTimes(1);

    // Different content on already posted document throws
    const modifiedPostedDoc = structuredClone(postedDoc);
    modifiedPostedDoc.newsletter.news_collections[0].language_variants[0].content_text = "Edited text [A1]";
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(makeRecord({ status: "posted", document: modifiedPostedDoc })));
    await expect(
      store.postDocumentToX({ documentId: "doc-1", collectionId: "collection-1", language: "en" }),
    ).rejects.toThrow(/different content/);

    // XPublishError wrapped in NewsletterDocumentError; generic Error rethrown
    NewsletterDocumentModel.findById.mockReturnValue(makeQuery(authRec));
    postToX.mockRejectedValueOnce(new XPublishError("rate limited"));
    await expect(
      store.postDocumentToX({ documentId: "doc-1", collectionId: "collection-1", language: "en" }),
    ).rejects.toThrow(NewsletterDocumentError);

    postToX.mockRejectedValueOnce(new TypeError("socket closed"));
    await expect(
      store.postDocumentToX({ documentId: "doc-1", collectionId: "collection-1", language: "en" }),
    ).rejects.toThrow(TypeError);
  });
});
