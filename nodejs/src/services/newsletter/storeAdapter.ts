import type { CitationReference, JsonRecord } from "../../types/domain.js";
import { newsletterStore } from "../newsletterStore.js";
import type { NewsletterRepositoryPort } from "./ports.js";

export class NewsletterStoreAdapter implements NewsletterRepositoryPort {
  async latestDocument() {
    return newsletterStore().latestDocument();
  }

  async listDocuments(status?: string, limit?: number, offset?: number, sortBy?: "updated_at" | "post_date" | "created_at", sortDir?: "asc" | "desc") {
    return newsletterStore().listDocuments(status, limit, offset, sortBy, sortDir);
  }

  async getDocument(documentId: string) {
    return newsletterStore().getDocument(documentId);
  }

  async findPublishingContextForArticle(articleId: string, language: "tr") {
    return newsletterStore().findPublishingContextForArticle(articleId, language);
  }

  async listVersions(args: {
    documentId: string;
    collectionId?: string;
    language?: string;
    limit?: number;
    offset?: number;
    sortDir?: "asc" | "desc";
  }) {
    return newsletterStore().listVersions(args);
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
    return newsletterStore().saveDraft(args);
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
    return newsletterStore().refineWithChatbot(args);
  }

  async authorize(documentId: string, note?: string | null, options?: { collectionId?: string; language?: string }) {
    return newsletterStore().authorize(documentId, note, options);
  }

  async postDocumentToX(args: { documentId: string; collectionId: string; language: string; note?: string | null }) {
    return newsletterStore().postDocumentToX(args);
  }

  async approveNewsItem(args: {
    documentId: string;
    collectionId: string;
    articleId: string;
    approved: boolean;
    actor?: string;
    note?: string | null;
  }) {
    return newsletterStore().approveNewsItem(args);
  }

  async markManualPosted(documentId: string, note?: string | null) {
    return newsletterStore().markManualPosted(documentId, note);
  }

  async markDeleted(documentId: string, note?: string | null) {
    return newsletterStore().markDeleted(documentId, note);
  }

  async rollbackToVersion(args: { documentId: string; versionId: string; note?: string | null }) {
    return newsletterStore().rollbackToVersion(args);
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
    return newsletterStore().upsertPipelineDraft(args);
  }

  async findDocumentByDailyPostId(dailyPostId: string) {
    return newsletterStore().findDocumentByDailyPostId(dailyPostId);
  }
}
