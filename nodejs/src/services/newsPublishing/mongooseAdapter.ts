import crypto from "node:crypto";
import { ArticleModel, PostedNewsModel, RawItemModel } from "../../infrastructure/mongodb/models.js";
import { NewsletterDocumentError, newsletterStore } from "../newsletterStore.js";
import { redactPublishingData } from "./guardrails.js";
import type {
  ApprovedNewsContext,
  DryRunPublishReceipt,
  HumanApprovalEvidence,
  NewsPublishingAuditPort,
  NewsPublishingRepositoryPort,
  PostedNewsRecord,
  XPostRewriteResult,
} from "./ports.js";

function toRecord(value: unknown): PostedNewsRecord {
  const row = value as Record<string, unknown>;
  return {
    id: String(row.id), dedupeKey: String(row.dedupeKey), newsletterDocumentId: String(row.newsletterDocumentId),
    collectionId: String(row.collectionId), articleId: String(row.articleId), language: String(row.language),
    sourceTitle: String(row.sourceTitle), sourceUrl: String(row.sourceUrl),
    sourcePublishedAt: row.sourcePublishedAt instanceof Date ? row.sourcePublishedAt : null,
    rewrittenText: String(row.rewrittenText),
    contentHash: String(row.contentHash || ""),
    mediaUrl: row.mediaUrl == null ? null : String(row.mediaUrl), agentProvider: String(row.agentProvider),
    agentModel: String(row.agentModel), agentMode: String(row.agentMode), status: String(row.status),
    approvalStatus: row.approvalStatus ? String(row.approvalStatus) : undefined,
    approvedBy: row.approvedBy == null ? null : String(row.approvedBy),
    approvedAt: row.approvedAt instanceof Date ? row.approvedAt : null,
    channel: row.channel ? String(row.channel) : "x",
    dryRunReceipt: row.dryRunReceipt && typeof row.dryRunReceipt === "object" ? row.dryRunReceipt as DryRunPublishReceipt : null,
    xPostId: row.xPostId == null ? null : String(row.xPostId), xPostUrl: row.xPostUrl == null ? null : String(row.xPostUrl),
    postedAt: row.postedAt instanceof Date ? row.postedAt : null,
    approvalHistory: Array.isArray(row.approvalHistory) ? row.approvalHistory as any : [],
  };
}

function safeError(error: unknown): string {
  return String(redactPublishingData(error instanceof Error ? error.message : String(error))).slice(0, 1_000);
}

function isDuplicateKey(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && Number((error as { code?: unknown }).code) === 11000);
}

export class MongooseNewsPublishingRepository implements NewsPublishingRepositoryPort {
  constructor(private readonly audit: NewsPublishingAuditPort = { warning() {} }) {}

  private async updateProjection(args: {
    documentId: string; collectionId: string; articleId: string;
    status: "posting" | "posted" | "failed" | "uncertain" | "dry_run"; postedNewsId: string;
  }) {
    try {
      await newsletterStore().markNewsXPostStatus(args);
    } catch (error) {
      this.audit.warning({ documentId: args.documentId, articleId: args.articleId, status: args.status, error: safeError(error) }, "posted_news_projection_update_failed");
    }
  }

  private async resolveContext(
    args: { documentId: string; collectionId: string; articleId: string; language: string },
    requireApproved: boolean,
  ): Promise<ApprovedNewsContext> {
    const doc = await newsletterStore().getDocument(args.documentId);
    if (!doc) throw new NewsletterDocumentError("Newsletter document not found");
    if (doc.status === "deleted") throw new NewsletterDocumentError("Deleted newsletter news cannot be published");
    const collection = doc.newsletter.news_collections.find((item) => item.collection_id === args.collectionId);
    if (!collection) throw new NewsletterDocumentError(`Collection not found: ${args.collectionId}`);
    const news = collection.news.find((item) => String(item.article_id || "") === args.articleId);
    if (!news) throw new NewsletterDocumentError(`News item not found: ${args.articleId}`);
    if (requireApproved && String(news.approval_status || "pending") !== "approved") {
      throw new NewsletterDocumentError("News item must be approved before publishing to X");
    }

    const article = await ArticleModel.findById(args.articleId).lean() as Record<string, unknown> | null;
    if (!article) throw new NewsletterDocumentError(`Article not found: ${args.articleId}`);
    const language = String(args.language || "en").trim().toLowerCase();
    const variants = Array.isArray(article.variants) ? article.variants as Array<Record<string, unknown>> : [];
    const variant = language === String(article.language) ? null : variants.find((item) => item.language === language) ?? null;
    const rawItem = article.rawItemId == null
      ? null
      : await RawItemModel.findById(article.rawItemId).select({ rawPayload: 1 }).lean() as { rawPayload?: Record<string, unknown> } | null;
    return {
      documentId: doc.id, collectionId: collection.collection_id, articleId: String(article._id), language,
      title: String(variant?.title || article.title || news.title || ""),
      summary: String(variant?.summary || article.summary || news.summary || ""),
      fullText: article.fullText == null ? null : String(article.fullText),
      extractedFacts: article.extractedFacts && typeof article.extractedFacts === "object"
        ? article.extractedFacts as Record<string, unknown>
        : null,
      entities: article.entities && typeof article.entities === "object"
        ? article.entities as Record<string, unknown>
        : null,
      url: String(article.url || news.url || ""), topic: String(article.topic || news.topic || "OTHER"),
      publishedAt: article.publishedAt instanceof Date ? article.publishedAt : null,
      rawPayload: rawItem?.rawPayload ?? null,
    };
  }

  async getApprovedContext(args: { documentId: string; collectionId: string; articleId: string; language: string }) {
    return this.resolveContext(args, true);
  }

  async getReviewContext(args: { documentId: string; collectionId: string; articleId: string; language: string }) {
    return this.resolveContext(args, false);
  }

  async findByDedupeKey(dedupeKey: string): Promise<PostedNewsRecord | null> {
    const row = await PostedNewsModel.findOne({ dedupeKey }).lean();
    return row ? toRecord(row) : null;
  }

  async findById(id: string): Promise<PostedNewsRecord | null> {
    const row = await PostedNewsModel.findOne({ id }).lean();
    return row ? toRecord(row) : null;
  }

  async reserve(args: { dedupeKey: string; context: ApprovedNewsContext; rewrite: XPostRewriteResult; contentHash: string; humanApproval?: HumanApprovalEvidence; status?: "pending_approval" | "posting" }): Promise<{ record: PostedNewsRecord; created: boolean }> {
    const id = crypto.randomUUID();
    try {
      const row = await PostedNewsModel.create({
        id, dedupeKey: args.dedupeKey, newsletterDocumentId: args.context.documentId, collectionId: args.context.collectionId,
        articleId: args.context.articleId, language: args.context.language, sourceTitle: args.context.title,
        sourceUrl: args.context.url, rewrittenText: args.rewrite.text, mediaUrl: args.rewrite.mediaUrl,
        contentHash: args.contentHash, agentProvider: args.rewrite.provider, agentModel: args.rewrite.model,
        agentMode: args.rewrite.mode, agentAudit: redactPublishingData(args.rewrite.audit), status: args.status || "posting",
        approvalHistory: args.humanApproval ? [redactPublishingData(args.humanApproval)] : [],
      });
      const record = toRecord(row.toObject());
      if (record.status === "posting") {
        await this.updateProjection({ documentId: record.newsletterDocumentId, collectionId: record.collectionId, articleId: record.articleId, status: "posting", postedNewsId: record.id });
      }
      return { record, created: true };
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      const existing = await this.findByDedupeKey(args.dedupeKey);
      if (!existing) throw error;
      return { record: existing, created: false };
    }
  }

  async activateForPublishing(args: { id: string; dedupeKey: string; humanApproval: HumanApprovalEvidence }): Promise<PostedNewsRecord> {
    const row = await PostedNewsModel.findOneAndUpdate(
      { id: args.id, dedupeKey: args.dedupeKey, status: { $in: ["pending_approval", "failed"] } },
      {
        $set: { status: "posting", lastError: null },
        $push: { approvalHistory: redactPublishingData(args.humanApproval) },
      },
      { returnDocument: "after" },
    ).lean();
    if (!row) throw new NewsletterDocumentError("Prepared X draft changed concurrently or is not publishable");
    const record = toRecord(row);
    await this.updateProjection({
      documentId: record.newsletterDocumentId,
      collectionId: record.collectionId,
      articleId: record.articleId,
      status: "posting",
      postedNewsId: record.id,
    });
    return record;
  }

  private async update(id: string, update: Record<string, unknown>): Promise<PostedNewsRecord> {
    const row = await PostedNewsModel.findOneAndUpdate({ id }, { $set: update }, { returnDocument: "after" }).lean();
    if (!row) throw new NewsletterDocumentError("Posted news record not found");
    return toRecord(row);
  }

  async reactivateFailed(id: string): Promise<PostedNewsRecord> {
    const record = await this.update(id, { status: "posting", lastError: null });
    await this.updateProjection({ documentId: record.newsletterDocumentId, collectionId: record.collectionId, articleId: record.articleId, status: "posting", postedNewsId: record.id });
    return record;
  }

  async markPosted(id: string, result: { tweetId: string; url: string; postedAt: string }): Promise<PostedNewsRecord> {
    const record = await this.update(id, { status: "posted", xPostId: result.tweetId, xPostUrl: result.url, postedAt: new Date(result.postedAt), lastError: null });
    await this.updateProjection({ documentId: record.newsletterDocumentId, collectionId: record.collectionId, articleId: record.articleId, status: "posted", postedNewsId: record.id });
    return record;
  }

  async markDryRun(id: string, receipt: DryRunPublishReceipt, approval?: HumanApprovalEvidence): Promise<PostedNewsRecord> {
    const update: Record<string, unknown> = {
      status: "dry_run",
      approvalStatus: "approved",
      channel: "x",
      dryRunReceipt: receipt,
      xPostId: receipt.id,
      xPostUrl: null,
      postedAt: new Date(receipt.ts),
      lastError: null,
    };
    if (approval?.actor) {
      update.approvedBy = approval.actor;
      update.approvedAt = new Date(approval.confirmedAt || receipt.ts);
    }
    const record = await this.update(id, update);
    await this.updateProjection({ documentId: record.newsletterDocumentId, collectionId: record.collectionId, articleId: record.articleId, status: "dry_run", postedNewsId: record.id });
    return record;
  }

  async markFailed(id: string, status: "failed" | "uncertain", error: string): Promise<PostedNewsRecord> {
    const record = await this.update(id, { status, lastError: safeError(error) });
    await this.updateProjection({ documentId: record.newsletterDocumentId, collectionId: record.collectionId, articleId: record.articleId, status, postedNewsId: record.id });
    return record;
  }

  async list(args: { documentId?: string; collectionId?: string; status?: string; limit: number; offset: number }): Promise<{ items: PostedNewsRecord[]; total: number }> {
    const filter: Record<string, unknown> = {};
    if (args.documentId) filter.newsletterDocumentId = args.documentId;
    if (args.collectionId) filter.collectionId = args.collectionId;
    if (args.status) filter.status = args.status;
    const [rows, total] = await Promise.all([
      PostedNewsModel.find(filter).sort({ createdAt: -1 }).skip(args.offset).limit(args.limit).lean(),
      PostedNewsModel.countDocuments(filter),
    ]);
    return { items: rows.map(toRecord), total };
  }
}
