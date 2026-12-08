export type ApprovedNewsContext = {
  documentId: string;
  collectionId: string;
  articleId: string;
  language: string;
  title: string;
  summary: string;
  fullText?: string | null;
  extractedFacts?: Record<string, unknown> | null;
  entities?: Record<string, unknown> | null;
  url: string;
  topic: string;
  publishedAt: Date | null;
  rawPayload: Record<string, unknown> | null;
};

export type XPostRewriteResult = {
  text: string;
  provider: string;
  model: string;
  mode: "multimodal" | "text";
  mediaUrl: string | null;
  audit: Record<string, unknown>;
};

export type HumanApprovalEvidence = {
  action: "approve_and_publish_x";
  actor: string;
  account: string;
  confirmedAt: string;
};

export type XPublishingPreflight = {
  connected: true;
  username: string;
  scopes: string[];
  accessTokenExpiresAt: string;
  mode?: "dry-run" | "live";
  dryRun?: boolean;
};

export type DryRunPublishReceipt = {
  mode: "dry-run";
  posted: false;
  id: string;
  rendered: string;
  wouldPostTo: string;
  ts: string;
};

export type PostedNewsRecord = {
  id: string;
  dedupeKey: string;
  newsletterDocumentId: string;
  collectionId: string;
  articleId: string;
  language: string;
  sourceTitle: string;
  sourceUrl: string;
  sourcePublishedAt?: Date | null;
  rewrittenText: string;
  contentHash: string;
  mediaUrl: string | null;
  agentProvider: string;
  agentModel: string;
  agentMode: string;
  status: string;
  approvalStatus?: string;
  approvedBy?: string | null;
  approvedAt?: Date | null;
  channel?: string;
  dryRunReceipt?: DryRunPublishReceipt | null;
  xPostId: string | null;
  xPostUrl: string | null;
  postedAt: Date | null;
  approvalHistory?: HumanApprovalEvidence[];
};

export interface XPostRewriteAgentPort {
  rewrite(context: ApprovedNewsContext): Promise<XPostRewriteResult>;
}

export interface NewsPublishingRepositoryPort {
  getApprovedContext(args: { documentId: string; collectionId: string; articleId: string; language: string }): Promise<ApprovedNewsContext>;
  getReviewContext(args: { documentId: string; collectionId: string; articleId: string; language: string }): Promise<ApprovedNewsContext>;
  findByDedupeKey(dedupeKey: string): Promise<PostedNewsRecord | null>;
  findById(id: string): Promise<PostedNewsRecord | null>;
  reserve(args: {
    dedupeKey: string;
    context: ApprovedNewsContext;
    rewrite: XPostRewriteResult;
    contentHash: string;
    humanApproval?: HumanApprovalEvidence;
    status?: "pending_approval" | "posting";
  }): Promise<{ record: PostedNewsRecord; created: boolean }>;
  activateForPublishing(args: {
    id: string;
    dedupeKey: string;
    humanApproval: HumanApprovalEvidence;
  }): Promise<PostedNewsRecord>;
  reactivateFailed(id: string): Promise<PostedNewsRecord>;
  markPosted(id: string, result: { tweetId: string; url: string; postedAt: string }): Promise<PostedNewsRecord>;
  markDryRun?(id: string, receipt: DryRunPublishReceipt, approval?: HumanApprovalEvidence): Promise<PostedNewsRecord>;
  markFailed(id: string, status: "failed" | "uncertain", error: string): Promise<PostedNewsRecord>;
  list(args: { documentId?: string; collectionId?: string; status?: string; limit: number; offset: number }): Promise<{ items: PostedNewsRecord[]; total: number }>;
}

export interface XPublisherPort {
  post(text: string): Promise<{ tweetId: string; url: string; postedAt: string }>;
}

export interface NewsApprovalPort {
  approveNewsItem(args: {
    documentId: string;
    collectionId: string;
    articleId: string;
    approved: true;
    actor: string;
    note: string;
  }): Promise<unknown>;
}

export interface XPublishingPreflightPort {
  check(): Promise<XPublishingPreflight>;
}

export interface NewsPublishingAuditPort {
  warning(context: Record<string, unknown>, message: string): void;
}
