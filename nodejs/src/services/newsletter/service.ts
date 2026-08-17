import type { CitationReference, JsonRecord, NewsletterDocument } from "../../types/domain.js";
import { generateArticleVariant } from "../articleVariants.js";
import type { NewsletterArticleVariantPort, NewsletterRepositoryPort, NewsletterRunLogPort } from "./ports.js";

function normalizeText(value: unknown): string {
  return String(value || "").trim();
}

function normalizeCollectionNews(collection: unknown): Array<{ articleId: string }> {
  const rawNews = Array.isArray((collection as any)?.news) ? ((collection as any).news as unknown[]) : [];
  return rawNews
    .map((item) => ({
      articleId: String((item as any)?.article_id || ""),
    }))
    .filter((item) => /^[a-f\d]{24}$/i.test(item.articleId));
}

export class NewsletterApplicationService {
  constructor(
    private readonly repository: NewsletterRepositoryPort,
    private readonly variantGateway: NewsletterArticleVariantPort,
    private readonly runLogGateway: NewsletterRunLogPort,
  ) {}

  async latestDocument() {
    return this.repository.latestDocument();
  }

  async listDocuments(
    status?: string,
    limit?: number,
    offset?: number,
    sortBy?: "updated_at" | "post_date" | "created_at",
    sortDir?: "asc" | "desc",
  ) {
    return this.repository.listDocuments(status, limit, offset, sortBy, sortDir);
  }

  async getDocument(documentId: string) {
    return this.repository.getDocument(documentId);
  }

  async findPublishingContextForArticle(articleId: string, language: string) {
    const normalizedArticleId = normalizeText(articleId);
    if (!/^[a-f\d]{24}$/i.test(normalizedArticleId)) {
      throw new Error("articleId must be a valid MongoDB ObjectId");
    }
    if (normalizeText(language).toLowerCase() !== "tr") {
      throw new Error("X publishing context is available only for Turkish news");
    }
    return this.repository.findPublishingContextForArticle(normalizedArticleId, "tr");
  }

  async listVersions(args: {
    documentId: string;
    collectionId?: string;
    language?: string;
    limit?: number;
    offset?: number;
    sortDir?: "asc" | "desc";
  }) {
    return this.repository.listVersions(args);
  }

  async saveDraft(args: {
    documentId: string;
    collectionId: string;
    language: string;
    headline: string;
    contentMarkdown: string;
    contentText: string;
    tone: string;
    contextLevel: string;
    note?: string | null;
  }) {
    return this.repository.saveDraft(args);
  }

  async refineWithChatbot(args: {
    documentId: string;
    collectionId: string;
    sourceLanguage: string;
    targetLanguage: string;
    tone: string;
    contextLevel: string;
    userInstruction?: string | null;
  }) {
    return this.repository.refineWithChatbot(args);
  }

  async authorize(
    documentId: string,
    note?: string | null,
    options?: { collectionId?: string; language?: string },
  ) {
    return this.repository.authorize(documentId, note, options);
  }

  async postDocumentToX(args: {
    documentId: string;
    collectionId: string;
    language: string;
    note?: string | null;
  }) {
    return this.repository.postDocumentToX(args);
  }

  async approveNewsItem(args: {
    documentId: string;
    collectionId: string;
    articleId: string;
    approved: boolean;
    actor?: string;
    note?: string | null;
  }): Promise<NewsletterDocument> {
    if (!/^[a-f\d]{24}$/i.test(args.articleId)) {
      throw new Error("articleId must be a valid MongoDB ObjectId");
    }
    return this.repository.approveNewsItem(args);
  }

  async markManualPosted(documentId: string, note?: string | null) {
    return this.repository.markManualPosted(documentId, note);
  }

  async markDeleted(documentId: string, note?: string | null) {
    return this.repository.markDeleted(documentId, note);
  }

  async rollbackToVersion(args: { documentId: string; versionId: string; note?: string | null }) {
    return this.repository.rollbackToVersion(args);
  }

  async upsertPipelineDraft(args: {
    runId: string;
    postDate: string;
    dailyPostId: string;
    outputLanguage: string;
    headline: string;
    contentMarkdown: string;
    contentText: string;
    selectedNews: JsonRecord[];
    citationCatalog?: CitationReference[];
  }) {
    return this.repository.upsertPipelineDraft(args);
  }

  async findDocumentByDailyPostId(dailyPostId: string) {
    return this.repository.findDocumentByDailyPostId(dailyPostId);
  }

  async approveConvertToTurkish(args: {
    documentId: string;
    collectionId: string;
    tone: string;
    contextLevel: string;
    userInstruction?: string | null;
    sourceLanguage?: string | null;
    articleLimit?: number;
    note?: string | null;
    onRunCompleted?: (runId: string) => Promise<void>;
  }): Promise<{
    document: NewsletterDocument;
    turkishNews: {
      language: "tr";
      processed: number;
      upserted: number;
      errors: string[];
    };
  }> {
    const collectionId = normalizeText(args.collectionId);
    if (!collectionId) {
      throw new Error("collectionId is required");
    }

    const tone = normalizeText(args.tone).toLowerCase() || "playful";
    const contextLevel = normalizeText(args.contextLevel).toLowerCase() || "turkish,standard,automotive,ev";
    const sourceLanguage = normalizeText(args.sourceLanguage || "en").toLowerCase() || "en";
    const articleLimit = Number.isFinite(Number(args.articleLimit)) ? Math.max(0, Math.floor(Number(args.articleLimit))) : 0;

    await this.repository.authorize(args.documentId, args.note || "approve_convert_tr", {
      collectionId,
      language: "en",
    });

    const refined = await this.repository.refineWithChatbot({
      documentId: args.documentId,
      collectionId,
      sourceLanguage,
      targetLanguage: "tr",
      tone,
      contextLevel,
      userInstruction: args.userInstruction,
    });

    const collection = (refined.newsletter?.news_collections || []).find((item) => item.collection_id === collectionId);
    const news = normalizeCollectionNews(collection);
    const articleIds = articleLimit > 0 ? news.slice(0, articleLimit).map((item) => item.articleId) : news.map((item) => item.articleId);
    const runId = normalizeText((refined as any).pipeline_run_id);
    const runExists = runId ? await this.runLogGateway.runExists(runId) : false;
    const log = async (entry: {
      level: "info" | "warning" | "error";
      step: string;
      message: string;
      payload?: unknown;
    }) => {
      if (!runExists || !runId) return;
      await this.runLogGateway.appendLog({
        runId,
        level: entry.level,
        step: entry.step,
        message: entry.message,
        payload: entry.payload,
      });
    };

    await log({
      level: "info",
      step: "turkish_news",
      message: "Approve & convert to Turkish started",
      payload: { documentId: args.documentId, collectionId, articleIdsCount: articleIds.length },
    });

    const articles = await this.variantGateway.findArticlesByIds(articleIds);
    const errors: string[] = [];
    let upserted = 0;

    for (const article of articles) {
      try {
        const result = await generateArticleVariant({
          article,
          sourceLanguage: sourceLanguage || String(article.language || "en"),
          targetLanguage: "tr",
          tone,
          contextLevel,
        });

        await this.variantGateway.upsertTurkishVariant({
          article,
          sourceLanguage: sourceLanguage || String(article.language || "en"),
          tone,
          contextLevel,
          title: result.output.title,
          summary: result.output.summary,
          provider: result.provider,
          request: result.request,
          response: result.response,
        });

        upserted += 1;
        await log({
          level: "info",
          step: "turkish_news",
          message: `Turkish news variant upserted (articleId=${article.id})`,
        });
      } catch (error) {
        const message = String(error instanceof Error ? error.message : error);
        errors.push(message);
        await log({
          level: "warning",
          step: "turkish_news",
          message: `Turkish news variant failed (articleId=${article.id})`,
          payload: { error: message },
        });
      }
    }

    await log({
      level: errors.length ? "warning" : "info",
      step: "turkish_news",
      message: "Approve & convert to Turkish completed",
      payload: { upserted, errorsCount: errors.length },
    });

    if (runExists && runId && args.onRunCompleted) {
      await args.onRunCompleted(runId);
    }

    return {
      document: refined,
      turkishNews: {
        language: "tr",
        processed: articleIds.length,
        upserted,
        errors: errors.slice(0, 20),
      },
    };
  }
}
