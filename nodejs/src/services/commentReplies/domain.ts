import crypto from "node:crypto";
import {
  COMMENT_REPLIES_LIMITS,
  COMMENT_REPLY_PLATFORMS,
  type CommentEscalationReason,
  type CommentReplyAuditAction,
  type CommentReplyAuditEntry,
  type CommentReplyOutboxEvent,
  type CommentReplyOutboxEventType,
  type CommentReplyPlatform,
} from "./types.js";

export class CommentRepliesError extends Error {}
export class CommentRepliesGateError extends CommentRepliesError {}

const PII_PATTERNS: RegExp[] = [
  /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/,
  /(?:\+?\d[\d\s\-()]{7,}\d)/,
  /\b\d{3}-\d{2}-\d{4}\b/,
];

const PROHIBITED_TOPIC_PATTERN =
  /\b(invest|investment|stock|stocks|crypto|financial advice|medical|cure|treatment|diagnosis|election|candidate|politician|political party|vote for)\b/i;

const ABUSE_TROLL_PATTERN =
  /\b(scam(?:mer|mers)?|idiot(?:s)?|moron(?:s)?|garbage|stupid|trash|fraud)\b/i;

export type CommentSafetyEvaluation =
  | { safeForAutoDraft: true; reason: null }
  | { safeForAutoDraft: false; reason: CommentEscalationReason };

/**
 * Classifies incoming comments or drafted replies against DEN-72 moderation & safety rules.
 */
export function classifyCommentSafety(text: string): CommentSafetyEvaluation {
  const normalized = String(text ?? "").replace(/\s+/g, " ").trim();
  if (PII_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return { safeForAutoDraft: false, reason: "contains_pii" };
  }
  if (PROHIBITED_TOPIC_PATTERN.test(normalized)) {
    return {
      safeForAutoDraft: false,
      reason: "prohibited_topic_financial_medical_politics",
    };
  }
  if (ABUSE_TROLL_PATTERN.test(normalized)) {
    return { safeForAutoDraft: false, reason: "abusive_or_troll" };
  }
  return { safeForAutoDraft: true, reason: null };
}

/**
 * Validates and bounds drafted reply text; throws if moderation policy is violated.
 */
export function sanitizeOrBlockDraftReply(
  text: string,
  maxChars: number = COMMENT_REPLIES_LIMITS.maxReplyChars,
): string {
  const normalized = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) {
    throw new CommentRepliesError("Drafted reply must be non-empty.");
  }
  const safety = classifyCommentSafety(normalized);
  if (!safety.safeForAutoDraft) {
    throw new CommentRepliesError(`Draft reply violates moderation policy (${safety.reason}).`);
  }
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 3).trimEnd()}...`;
}

export function assertValidReplyPlatform(platform: unknown): CommentReplyPlatform {
  const normalized = String(platform ?? "").trim() as CommentReplyPlatform;
  if (!COMMENT_REPLY_PLATFORMS.includes(normalized)) {
    throw new CommentRepliesError(`Unsupported comment reply platform: ${String(platform)}`);
  }
  return normalized;
}

export function commentReplyApprovalConfirmationPhrase(runId: string): string {
  const cleaned = String(runId ?? "").trim();
  if (!cleaned) {
    throw new CommentRepliesError("runId must be non-empty for approval confirmation.");
  }
  return `CONFIRM-DEN-62-COMMENT-REPLY-${cleaned}`;
}

export function buildCommentReplyOutboxEvent(
  type: CommentReplyOutboxEventType,
  subject: string,
  data: Record<string, unknown>,
  now: Date,
): CommentReplyOutboxEvent {
  return {
    specversion: "1.0",
    id: crypto.randomUUID(),
    source: "/den/services/comment-replies",
    type,
    subject,
    time: now.toISOString(),
    datacontenttype: "application/json",
    data,
  };
}

export function buildCommentReplyAuditEntry(input: {
  runId: string;
  commentId: string | null;
  platform: CommentReplyPlatform | null;
  action: CommentReplyAuditAction;
  detail: string;
  now: Date;
}): CommentReplyAuditEntry {
  return {
    id: crypto.randomUUID(),
    runId: input.runId,
    commentId: input.commentId,
    platform: input.platform,
    action: input.action,
    detail: input.detail,
    timestamp: input.now.toISOString(),
  };
}
