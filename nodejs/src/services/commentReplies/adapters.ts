import {
  COMMENT_REPLIES_LIMITS,
  type CommentReplyAuditEntry,
  type CommentReplyBatchResult,
  type CommentReplyOutboxEvent,
  type CommentReplyPlatform,
  type IncomingCommentItem,
} from "./types.js";
import type {
  CommentRepliesAuditPort,
  CommentRepliesOutboxPort,
  CommentRepliesRepositoryPort,
  CommentReplyDrafterPort,
  CommentReplyTransportPort,
} from "./ports.js";

export function createInMemoryCommentRepliesPorts(options?: {
  onDraftReply?: (input: { runId: string; comment: IncomingCommentItem }) => Promise<string>;
  onPublishReply?: (input: {
    runId: string;
    platform: CommentReplyPlatform;
    commentId: string;
    postId: string;
    replyText: string;
  }) => Promise<{ replyId: string; publishedAt: string }>;
}) {
  const byIdempotencyKey = new Map<string, CommentReplyBatchResult>();
  const dailyCounts = new Map<string, number>();
  const events: CommentReplyOutboxEvent[] = [];
  const audits: CommentReplyAuditEntry[] = [];

  const repo: CommentRepliesRepositoryPort = {
    async findByIdempotencyKey(idempotencyKey) {
      const existing = byIdempotencyKey.get(idempotencyKey);
      return existing ? structuredClone(existing) : null;
    },
    async saveBatchResult(result) {
      byIdempotencyKey.set(result.idempotencyKey, structuredClone(result));
    },
    async getDailyDispatchCount(dayKey) {
      return dailyCounts.get(dayKey) ?? 0;
    },
    async incrementDailyDispatchCount(dayKey) {
      const next = (dailyCounts.get(dayKey) ?? 0) + 1;
      dailyCounts.set(dayKey, next);
      return next;
    },
  };

  const drafter: CommentReplyDrafterPort = {
    async draftReply(input) {
      if (options?.onDraftReply) {
        return options.onDraftReply(input);
      }
      return `Thanks for reading our EV report on ${input.comment.postId}.`;
    },
  };

  let seq = 0;
  const transport: CommentReplyTransportPort = {
    async publishReply(input) {
      if (options?.onPublishReply) {
        return options.onPublishReply(input);
      }
      seq += 1;
      return {
        replyId: `dry-reply-${seq}`,
        publishedAt: new Date().toISOString(),
      };
    },
  };

  const outbox: CommentRepliesOutboxPort = {
    async append(event) {
      if (events.length >= COMMENT_REPLIES_LIMITS.maxOutboxEvents) {
        events.shift();
      }
      events.push(structuredClone(event));
    },
  };

  const audit: CommentRepliesAuditPort = {
    async record(entry) {
      if (audits.length >= COMMENT_REPLIES_LIMITS.maxAuditEntries) {
        audits.shift();
      }
      audits.push(structuredClone(entry));
    },
  };

  return {
    repo,
    drafter,
    transport,
    outbox,
    audit,
    outboxEvents: () => events.map((e) => structuredClone(e)),
    auditEntries: () => audits.map((a) => structuredClone(a)),
  };
}
