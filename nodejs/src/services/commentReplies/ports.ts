import type {
  CommentReplyAuditEntry,
  CommentReplyBatchResult,
  CommentReplyOutboxEvent,
  CommentReplyPlatform,
  IncomingCommentItem,
} from "./types.js";

export interface CommentRepliesRepositoryPort {
  findByIdempotencyKey(idempotencyKey: string): Promise<CommentReplyBatchResult | null>;
  saveBatchResult(result: CommentReplyBatchResult): Promise<void>;
  getDailyDispatchCount(dayKey: string): Promise<number>;
  incrementDailyDispatchCount(dayKey: string): Promise<number>;
}

export interface CommentReplyDrafterPort {
  draftReply(input: {
    runId: string;
    comment: IncomingCommentItem;
  }): Promise<string>;
}

export interface CommentReplyTransportPort {
  publishReply(input: {
    runId: string;
    platform: CommentReplyPlatform;
    commentId: string;
    postId: string;
    replyText: string;
  }): Promise<{ replyId: string; publishedAt: string }>;
}

export interface CommentRepliesOutboxPort {
  append(event: CommentReplyOutboxEvent): Promise<void>;
}

export interface CommentRepliesAuditPort {
  record(entry: CommentReplyAuditEntry): Promise<void>;
}
