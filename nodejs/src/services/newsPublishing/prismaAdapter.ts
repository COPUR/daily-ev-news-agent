import { prisma } from "../../db/client.js";
import crypto from "node:crypto";
import { NewsletterDocumentError, newsletterStore } from "../newsletterStore.js";
import type {
  ApprovedNewsContext,
  NewsPublishingAuditPort,
  NewsPublishingRepositoryPort,
  PostedNewsRecord,
  XPostRewriteResult,
} from "./ports.js";
import { redactPublishingData } from "./guardrails.js";

function toRecord(row: any): PostedNewsRecord {
  return {
    id: row.id,
    dedupeKey: row.dedupeKey,
    newsletterDocumentId: row.newsletterDocumentId,
    collectionId: row.collectionId,
    articleId: row.articleId,
    language: row.language,
    sourceTitle: row.sourceTitle,
    sourceUrl: row.sourceUrl,
    rewrittenText: row.rewrittenText,
    mediaUrl: row.mediaUrl,
    agentProvider: row.agentProvider,
    agentModel: row.agentModel,
    agentMode: row.agentMode,
    status: row.status,
    xPostId: row.xPostId,
    xPostUrl: row.xPostUrl,
    postedAt: row.postedAt,
  };
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return String(redactPublishingData(message)).slice(0, 1000);
}

export class PrismaNewsPublishingRepository implements NewsPublishingRepositoryPort {
  constructor(private readonly audit: NewsPublishingAuditPort = { warning() {} }) {}

  private async updateProjection(args: {
    documentId: string;
    collectionId: string;
    articleId: number;
    status: "posting" | "posted" | "failed" | "uncertain";
    postedNewsId: string;
  }) {
    try {
      await newsletterStore().markNewsXPostStatus(args);
    } catch (error) {
      this.audit.warning({
        documentId: args.documentId,
        articleId: args.articleId,
        status: args.status,
        error: safeError(error),
      }, "posted_news_projection_update_failed");
    }
  }

  async getApprovedContext(args: {
    documentId: string;
    collectionId: string;
    articleId: number;
    language: string;
  }): Promise<ApprovedNewsContext> {
    const doc = await newsletterStore().getDocument(args.documentId);
    if (!doc) throw new NewsletterDocumentError("Newsletter document not found");
    if (doc.status === "deleted") throw new NewsletterDocumentError("Deleted newsletter news cannot be published");
    const collection = doc.newsletter.news_collections.find((item) => item.collection_id === args.collectionId);
    if (!collection) throw new NewsletterDocumentError(`Collection not found: ${args.collectionId}`);
    const news = collection.news.find((item) => Number(item.article_id || 0) === args.articleId);
    if (!news) throw new NewsletterDocumentError(`News item not found: ${args.articleId}`);
    if (String(news.approval_status || "pending") !== "approved") {
      throw new NewsletterDocumentError("News item must be approved before publishing to X");
    }

    const article = await prisma.article.findUnique({
      where: { id: args.articleId },
      include: { rawItem: true },
    });
    if (!article) throw new NewsletterDocumentError(`Article not found: ${args.articleId}`);
    const language = String(args.language || "en").trim().toLowerCase();
    const variant = language === article.language
      ? null
      : await prisma.articleVariant.findUnique({ where: { articleId_language: { articleId: article.id, language } } });

    return {
      documentId: doc.id,
      collectionId: collection.collection_id,
      articleId: article.id,
      language,
      title: String(variant?.title || article.title || news.title || ""),
      summary: String(variant?.summary || article.summary || news.summary || ""),
      url: String(article.url || news.url || ""),
      topic: String(article.topic || news.topic || "OTHER"),
      publishedAt: article.publishedAt,
      rawPayload: article.rawItem?.rawPayload || null,
    };
  }

  async findByDedupeKey(dedupeKey: string): Promise<PostedNewsRecord | null> {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      'SELECT * FROM "posted_news" WHERE "dedupeKey" = ? LIMIT 1',
      dedupeKey,
    );
    const row = rows[0];
    return row ? toRecord(row) : null;
  }

  async reserve(args: {
    dedupeKey: string;
    context: ApprovedNewsContext;
    rewrite: XPostRewriteResult;
    contentHash: string;
  }): Promise<{ record: PostedNewsRecord; created: boolean }> {
    const id = crypto.randomUUID();
    const now = new Date();
    try {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "posted_news" (
          "id", "dedupeKey", "newsletterDocumentId", "collectionId", "articleId", "language",
          "sourceTitle", "sourceUrl", "rewrittenText", "mediaUrl", "contentHash", "agentProvider",
          "agentModel", "agentMode", "agentAuditJson", "status", "createdAt", "updatedAt"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'posting', ?, ?)`,
        id,
        args.dedupeKey,
        args.context.documentId,
        args.context.collectionId,
        args.context.articleId,
        args.context.language,
        args.context.title,
        args.context.url,
        args.rewrite.text,
        args.rewrite.mediaUrl,
        args.contentHash,
        args.rewrite.provider,
        args.rewrite.model,
        args.rewrite.mode,
        JSON.stringify(redactPublishingData(args.rewrite.audit)),
        now,
        now,
      );
      const row = (await prisma.$queryRawUnsafe<any[]>('SELECT * FROM "posted_news" WHERE "id" = ?', id))[0];
      await this.updateProjection({
        documentId: args.context.documentId,
        collectionId: args.context.collectionId,
        articleId: args.context.articleId,
        status: "posting",
        postedNewsId: row.id,
      });
      return { record: toRecord(row), created: true };
    } catch (error) {
      const existing = await this.findByDedupeKey(args.dedupeKey);
      if (!existing) throw error;
      return { record: existing, created: false };
    }
  }

  async reactivateFailed(id: string): Promise<PostedNewsRecord> {
    await prisma.$executeRawUnsafe(
      'UPDATE "posted_news" SET "status" = \'posting\', "lastError" = NULL, "updatedAt" = ? WHERE "id" = ?',
      new Date(),
      id,
    );
    const row = (await prisma.$queryRawUnsafe<any[]>('SELECT * FROM "posted_news" WHERE "id" = ?', id))[0];
    if (!row) throw new NewsletterDocumentError("Posted news record not found");
    await this.updateProjection({
      documentId: row.newsletterDocumentId,
      collectionId: row.collectionId,
      articleId: row.articleId,
      status: "posting",
      postedNewsId: row.id,
    });
    return toRecord(row);
  }

  async markPosted(id: string, result: { tweetId: string; url: string; postedAt: string }): Promise<PostedNewsRecord> {
    await prisma.$executeRawUnsafe(
      `UPDATE "posted_news" SET "status" = 'posted', "xPostId" = ?, "xPostUrl" = ?,
       "postedAt" = ?, "lastError" = NULL, "updatedAt" = ? WHERE "id" = ?`,
      result.tweetId,
      result.url,
      new Date(result.postedAt),
      new Date(),
      id,
    );
    const row = (await prisma.$queryRawUnsafe<any[]>('SELECT * FROM "posted_news" WHERE "id" = ?', id))[0];
    if (!row) throw new NewsletterDocumentError("Posted news record not found");
    await this.updateProjection({
      documentId: row.newsletterDocumentId,
      collectionId: row.collectionId,
      articleId: row.articleId,
      status: "posted",
      postedNewsId: row.id,
    });
    return toRecord(row);
  }

  async markFailed(id: string, status: "failed" | "uncertain", error: string): Promise<PostedNewsRecord> {
    await prisma.$executeRawUnsafe(
      'UPDATE "posted_news" SET "status" = ?, "lastError" = ?, "updatedAt" = ? WHERE "id" = ?',
      status,
      safeError(error),
      new Date(),
      id,
    );
    const row = (await prisma.$queryRawUnsafe<any[]>('SELECT * FROM "posted_news" WHERE "id" = ?', id))[0];
    if (!row) throw new NewsletterDocumentError("Posted news record not found");
    await this.updateProjection({
      documentId: row.newsletterDocumentId,
      collectionId: row.collectionId,
      articleId: row.articleId,
      status,
      postedNewsId: row.id,
    });
    return toRecord(row);
  }

  async list(args: {
    documentId?: string;
    collectionId?: string;
    status?: string;
    limit: number;
    offset: number;
  }): Promise<{ items: PostedNewsRecord[]; total: number }> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (args.documentId) {
      clauses.push('"newsletterDocumentId" = ?');
      params.push(args.documentId);
    }
    if (args.collectionId) {
      clauses.push('"collectionId" = ?');
      params.push(args.collectionId);
    }
    if (args.status) {
      clauses.push('"status" = ?');
      params.push(args.status);
    }
    const whereSql = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM "posted_news"${whereSql} ORDER BY "createdAt" DESC LIMIT ? OFFSET ?`,
      ...params,
      args.limit,
      args.offset,
    );
    const countRows = await prisma.$queryRawUnsafe<Array<{ total: bigint | number }>>(
      `SELECT COUNT(*) AS "total" FROM "posted_news"${whereSql}`,
      ...params,
    );
    return { items: rows.map(toRecord), total: Number(countRows[0]?.total || 0) };
  }
}
