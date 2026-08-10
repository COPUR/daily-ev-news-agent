import crypto from "node:crypto";
import { type Db, type Document, MongoServerError, ObjectId } from "mongodb";
import type { XApprovalRepositoryPort } from "../../services/xApproval/ports.js";
import { X_APPROVAL_STATUSES, type XApprovalCandidate, type XApprovalDraft, type XApprovalStatus } from "../../services/xApproval/types.js";

const TESLA_SIGNAL = /\b(?:tesla|cybertruck|full self[- ]driving|fsd|model [s3xy])\b/i;
const DRAFT_PROJECTION = {
  _id: 0,
  id: 1,
  articleId: 1,
  language: 1,
  sourceTitle: 1,
  sourceUrl: 1,
  sourcePublishedAt: 1,
  rewrittenText: 1,
  mediaUrl: 1,
  agentProvider: 1,
  agentModel: 1,
  agentMode: 1,
  contentHash: 1,
  status: 1,
  xPostId: 1,
  xPostUrl: 1,
  postedAt: 1,
  createdAt: 1,
  updatedAt: 1,
} as const;

type ApprovalHistoryEvent = {
  action: string;
  actor: string;
  at: Date;
  transport: string;
  note?: string | null;
  confirmationSha256?: string;
  account?: string;
  contentHash?: string;
};

type XApprovalStoredDocument = {
  _id: ObjectId;
  id: string;
  workflowKind: string;
  status: XApprovalStatus;
  updatedAt: Date;
  approvalHistory: ApprovalHistoryEvent[];
};

function isoDate(value: unknown): string | null {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null;
}

function toDraft(row: Document): XApprovalDraft {
  const status = String(row.status || "");
  if (!X_APPROVAL_STATUSES.includes(status as XApprovalStatus)) {
    throw new Error("Stored X approval draft has an unsupported status.");
  }
  return {
    id: String(row.id || ""),
    articleId: String(row.articleId || ""),
    language: row.language === "en" ? "en" : "tr",
    sourceTitle: String(row.sourceTitle || ""),
    sourceUrl: String(row.sourceUrl || ""),
    sourcePublishedAt: isoDate(row.sourcePublishedAt),
    rewrittenText: String(row.rewrittenText || ""),
    mediaUrl: row.mediaUrl == null ? null : String(row.mediaUrl),
    agentProvider: String(row.agentProvider || ""),
    agentModel: String(row.agentModel || ""),
    agentMode: String(row.agentMode || "text"),
    contentHash: String(row.contentHash || ""),
    status: status as XApprovalStatus,
    xPostId: row.xPostId == null ? null : String(row.xPostId),
    xPostUrl: row.xPostUrl == null ? null : String(row.xPostUrl),
    postedAt: isoDate(row.postedAt),
    createdAt: isoDate(row.createdAt) || "",
    updatedAt: isoDate(row.updatedAt) || "",
  };
}

function dedupeKey(articleId: string, language: string): string {
  return crypto.createHash("sha256").update(`editorial-hitl|${articleId}|${language}`).digest("hex");
}

export class MongoXApprovalRepository implements XApprovalRepositoryPort {
  constructor(private readonly db: Db) {}

  async findTeslaCandidates(input: { since: Date; until: Date; limit: number }): Promise<XApprovalCandidate[]> {
    const rows = await this.db.collection<Document>("articles").find({
      publishedAt: { $gte: input.since, $lte: input.until },
      status: "new",
      $or: [
        { title: TESLA_SIGNAL },
        { summary: TESLA_SIGNAL },
        { tags: TESLA_SIGNAL },
      ],
    }, {
      projection: {
        _id: 1,
        title: 1,
        summary: 1,
        fullText: 1,
        extractedFacts: 1,
        entities: 1,
        url: 1,
        topic: 1,
        publishedAt: 1,
      },
    }).sort({ publishedAt: -1, relevanceScore: -1, _id: -1 }).limit(input.limit).toArray();

    return rows.flatMap((row) => {
      if (!(row._id instanceof ObjectId) || !(row.publishedAt instanceof Date)) return [];
      return [{
        articleId: String(row._id),
        title: String(row.title || ""),
        summary: String(row.summary || ""),
        fullText: row.fullText == null ? null : String(row.fullText),
        extractedFacts: row.extractedFacts && typeof row.extractedFacts === "object"
          ? row.extractedFacts as Record<string, unknown>
          : null,
        entities: row.entities && typeof row.entities === "object"
          ? row.entities as Record<string, unknown>
          : null,
        url: String(row.url || ""),
        topic: String(row.topic || "OTHER"),
        publishedAt: row.publishedAt,
      }];
    });
  }

  async findByArticle(input: { articleId: string; language: "en" | "tr" }): Promise<XApprovalDraft | null> {
    if (!ObjectId.isValid(input.articleId)) return null;
    const row = await this.db.collection<Document>("posted_news").findOne({
      articleId: new ObjectId(input.articleId),
      language: input.language,
      workflowKind: "editorial_hitl",
    }, { projection: DRAFT_PROJECTION, sort: { createdAt: -1 } });
    return row ? toDraft(row) : null;
  }

  async createPendingDraft(input: Parameters<XApprovalRepositoryPort["createPendingDraft"]>[0]): Promise<{ draft: XApprovalDraft; created: boolean }> {
    const id = crypto.randomUUID();
    const key = dedupeKey(input.candidate.articleId, input.language);
    const row = {
      id,
      dedupeKey: key,
      newsletterDocumentId: input.workflowId,
      collectionId: "tesla-x-approval",
      articleId: new ObjectId(input.candidate.articleId),
      language: input.language,
      sourceTitle: input.candidate.title,
      sourceUrl: input.candidate.url,
      sourcePublishedAt: input.candidate.publishedAt,
      rewrittenText: input.rewrite.text,
      mediaUrl: input.rewrite.mediaUrl,
      contentHash: crypto.createHash("sha256").update(input.rewrite.text).digest("hex"),
      agentProvider: input.rewrite.provider,
      agentModel: input.rewrite.model,
      agentMode: input.rewrite.mode,
      agentAudit: input.rewrite.audit,
      workflowKind: "editorial_hitl",
      status: "pending_approval",
      approvalHistory: [{
        action: "prepared",
        actor: input.requestedBy,
        at: input.requestedAt,
        transport: "mcp",
      }],
      xPostId: null,
      xPostUrl: null,
      postedAt: null,
      lastError: null,
      createdAt: input.requestedAt,
      updatedAt: input.requestedAt,
    };
    try {
      await this.db.collection<Document>("posted_news").insertOne(row);
      return { draft: toDraft(row), created: true };
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
      const existing = await this.db.collection<Document>("posted_news").findOne(
        { dedupeKey: key },
        { projection: DRAFT_PROJECTION },
      );
      if (!existing) throw error;
      return { draft: toDraft(existing), created: false };
    }
  }

  async listDrafts(input: { since: Date; status?: XApprovalStatus; limit: number }): Promise<XApprovalDraft[]> {
    const query: Document = {
      workflowKind: "editorial_hitl",
      sourcePublishedAt: { $gte: input.since },
    };
    if (input.status) query.status = input.status;
    const rows = await this.db.collection<Document>("posted_news")
      .find(query, { projection: DRAFT_PROJECTION })
      .sort({ sourcePublishedAt: -1, createdAt: -1 })
      .limit(input.limit)
      .toArray();
    return rows.map(toDraft);
  }

  async findById(id: string): Promise<XApprovalDraft | null> {
    const row = await this.db.collection<Document>("posted_news").findOne(
      { id, workflowKind: "editorial_hitl" },
      { projection: DRAFT_PROJECTION },
    );
    return row ? toDraft(row) : null;
  }

  async decide(input: Parameters<XApprovalRepositoryPort["decide"]>[0]): Promise<XApprovalDraft> {
    const status: XApprovalStatus = input.decision === "approve" ? "approved" : "rejected";
    const row = await this.db.collection<XApprovalStoredDocument>("posted_news").findOneAndUpdate(
      { id: input.id, workflowKind: "editorial_hitl", status: "pending_approval" },
      {
        $set: { status, updatedAt: input.decidedAt },
        $push: {
          approvalHistory: {
            action: status,
            actor: input.reviewer,
            at: input.decidedAt,
            transport: "mcp-form-elicitation",
            note: input.note,
            confirmationSha256: input.confirmationSha256,
          },
        },
      },
      { returnDocument: "after", projection: DRAFT_PROJECTION },
    );
    if (!row) throw new Error("X approval draft changed concurrently or is no longer pending.");
    return toDraft(row);
  }

  async activateForPublishing(input: Parameters<XApprovalRepositoryPort["activateForPublishing"]>[0]): Promise<XApprovalDraft> {
    const row = await this.db.collection<XApprovalStoredDocument>("posted_news").findOneAndUpdate(
      {
        id: input.id,
        workflowKind: "editorial_hitl",
        status: { $in: ["approved", "failed"] },
        contentHash: input.contentHash,
      },
      {
        $set: { status: "posting", lastError: null, updatedAt: input.confirmedAt },
        $push: {
          approvalHistory: {
            action: "publish_confirmed",
            actor: input.actor,
            at: input.confirmedAt,
            transport: "mcp-form-elicitation",
            account: input.account,
            contentHash: input.contentHash,
            confirmationSha256: input.confirmationSha256,
          },
        },
      },
      { returnDocument: "after", projection: DRAFT_PROJECTION },
    );
    if (!row) throw new Error("X approval draft changed concurrently or no longer matches the confirmed content.");
    return toDraft(row);
  }

  async markPosted(
    id: string,
    result: { tweetId: string; url: string; postedAt: string },
    updatedAt: Date,
  ): Promise<XApprovalDraft> {
    const postedAt = new Date(result.postedAt);
    if (!result.tweetId || !result.url || Number.isNaN(postedAt.getTime())) {
      throw new Error("X provider returned an invalid publication result.");
    }
    const row = await this.db.collection<XApprovalStoredDocument>("posted_news").findOneAndUpdate(
      { id, workflowKind: "editorial_hitl", status: "posting" },
      {
        $set: {
          status: "posted",
          xPostId: result.tweetId,
          xPostUrl: result.url,
          postedAt,
          lastError: null,
          updatedAt,
        },
        $push: {
          approvalHistory: {
            action: "posted",
            actor: "x-provider",
            at: updatedAt,
            transport: "x-api-v2",
          },
        },
      },
      { returnDocument: "after", projection: DRAFT_PROJECTION },
    );
    if (!row) throw new Error("X approval draft is no longer in posting state.");
    return toDraft(row);
  }

  async markFailed(
    id: string,
    status: "failed" | "uncertain",
    error: string,
    updatedAt: Date,
  ): Promise<XApprovalDraft> {
    const row = await this.db.collection<XApprovalStoredDocument>("posted_news").findOneAndUpdate(
      { id, workflowKind: "editorial_hitl", status: "posting" },
      {
        $set: { status, lastError: String(error || "X publication failed").slice(0, 500), updatedAt },
        $push: {
          approvalHistory: {
            action: status,
            actor: "x-provider",
            at: updatedAt,
            transport: "x-api-v2",
          },
        },
      },
      { returnDocument: "after", projection: DRAFT_PROJECTION },
    );
    if (!row) throw new Error("X approval draft is no longer in posting state.");
    return toDraft(row);
  }
}
