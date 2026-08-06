export type ApprovedNewsContext = {
  documentId: string;
  collectionId: string;
  articleId: string;
  language: string;
  title: string;
  summary: string;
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

export type PostedNewsRecord = {
  id: string;
  dedupeKey: string;
  newsletterDocumentId: string;
  collectionId: string;
  articleId: string;
  language: string;
  sourceTitle: string;
  sourceUrl: string;
  rewrittenText: string;
  mediaUrl: string | null;
  agentProvider: string;
  agentModel: string;
  agentMode: string;
  status: string;
  xPostId: string | null;
  xPostUrl: string | null;
  postedAt: Date | null;
};

export interface XPostRewriteAgentPort {
  rewrite(context: ApprovedNewsContext): Promise<XPostRewriteResult>;
}

export interface NewsPublishingRepositoryPort {
  getApprovedContext(args: { documentId: string; collectionId: string; articleId: string; language: string }): Promise<ApprovedNewsContext>;
  findByDedupeKey(dedupeKey: string): Promise<PostedNewsRecord | null>;
  reserve(args: {
    dedupeKey: string;
    context: ApprovedNewsContext;
    rewrite: XPostRewriteResult;
    contentHash: string;
  }): Promise<{ record: PostedNewsRecord; created: boolean }>;
  reactivateFailed(id: string): Promise<PostedNewsRecord>;
  markPosted(id: string, result: { tweetId: string; url: string; postedAt: string }): Promise<PostedNewsRecord>;
  markFailed(id: string, status: "failed" | "uncertain", error: string): Promise<PostedNewsRecord>;
  list(args: { documentId?: string; collectionId?: string; status?: string; limit: number; offset: number }): Promise<{ items: PostedNewsRecord[]; total: number }>;
}

export interface XPublisherPort {
  post(text: string): Promise<{ tweetId: string; url: string; postedAt: string }>;
}

export interface NewsPublishingAuditPort {
  warning(context: Record<string, unknown>, message: string): void;
}
