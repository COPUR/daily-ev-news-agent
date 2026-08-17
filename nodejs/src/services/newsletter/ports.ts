import type { ArticleRecord } from "../../domain/persistence.js";
import type {
  CitationReference,
  JsonRecord,
  NewsletterDocument,
  NewsletterNewsPublishingContext,
} from "../../types/domain.js";

export interface NewsletterRepositoryPort {
  latestDocument(): Promise<NewsletterDocument | null>;
  listDocuments(
    status?: string,
    limit?: number,
    offset?: number,
    sortBy?: "updated_at" | "post_date" | "created_at",
    sortDir?: "asc" | "desc",
  ): Promise<{ items: NewsletterDocument[]; total: number }>;
  getDocument(documentId: string): Promise<NewsletterDocument | null>;
  findPublishingContextForArticle(articleId: string, language: "tr"): Promise<NewsletterNewsPublishingContext | null>;
  listVersions(args: {
    documentId: string;
    collectionId?: string;
    language?: string;
    limit?: number;
    offset?: number;
    sortDir?: "asc" | "desc";
  }): Promise<{ items: JsonRecord[]; total: number }>;
  saveDraft(args: {
    documentId: string;
    collectionId: string;
    language: string;
    headline: string;
    contentMarkdown: string;
    contentText: string;
    tone: string;
    contextLevel: string;
    note?: string | null;
  }): Promise<NewsletterDocument>;
  refineWithChatbot(args: {
    documentId: string;
    collectionId: string;
    sourceLanguage: string;
    targetLanguage: string;
    tone: string;
    contextLevel: string;
    userInstruction?: string | null;
  }): Promise<NewsletterDocument>;
  authorize(
    documentId: string,
    note?: string | null,
    options?: { collectionId?: string; language?: string },
  ): Promise<NewsletterDocument>;
  approveNewsItem(args: {
    documentId: string;
    collectionId: string;
    articleId: string;
    approved: boolean;
    actor?: string;
    note?: string | null;
  }): Promise<NewsletterDocument>;
  postDocumentToX(args: {
    documentId: string;
    collectionId: string;
    language: string;
    note?: string | null;
  }): Promise<NewsletterDocument>;
  markManualPosted(documentId: string, note?: string | null): Promise<NewsletterDocument>;
  markDeleted(documentId: string, note?: string | null): Promise<NewsletterDocument>;
  rollbackToVersion(args: { documentId: string; versionId: string; note?: string | null }): Promise<NewsletterDocument>;
  upsertPipelineDraft(args: {
    runId: string;
    postDate: string;
    dailyPostId: string;
    outputLanguage: string;
    headline: string;
    contentMarkdown: string;
    contentText: string;
    selectedNews: JsonRecord[];
    citationCatalog?: CitationReference[];
  }): Promise<NewsletterDocument>;
  findDocumentByDailyPostId(dailyPostId: string): Promise<NewsletterDocument | null>;
}

export interface NewsletterArticleVariantPort {
  findArticlesByIds(articleIds: string[]): Promise<ArticleRecord[]>;
  upsertTurkishVariant(args: {
    article: ArticleRecord;
    sourceLanguage: string;
    tone: string;
    contextLevel: string;
    title: string;
    summary: string;
    provider: string;
    request: unknown;
    response: unknown;
  }): Promise<void>;
}

export interface NewsletterRunLogPort {
  runExists(runId: string): Promise<boolean>;
  appendLog(args: {
    runId: string;
    level: "info" | "warning" | "error";
    step: string;
    message: string;
    payload?: unknown;
  }): Promise<void>;
}
