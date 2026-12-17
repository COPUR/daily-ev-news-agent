export { createInMemoryCommentRepliesPorts } from "./adapters.js";
export {
  CommentRepliesError,
  CommentRepliesGateError,
  assertValidReplyPlatform,
  buildCommentReplyAuditEntry,
  buildCommentReplyOutboxEvent,
  classifyCommentSafety,
  commentReplyApprovalConfirmationPhrase,
  sanitizeOrBlockDraftReply,
  type CommentSafetyEvaluation,
} from "./domain.js";
export type {
  CommentRepliesAuditPort,
  CommentRepliesOutboxPort,
  CommentRepliesRepositoryPort,
  CommentReplyDrafterPort,
  CommentReplyTransportPort,
} from "./ports.js";
export { CommentRepliesService, parseCommentRepliesEnabled } from "./service.js";
export {
  COMMENT_REPLIES_LIMITS,
  COMMENT_REPLY_PLATFORMS,
  OFFICIAL_COMMENT_API_CHANNELS,
  type AutonomyLevel,
  type CommentEscalationReason,
  type CommentReplyApprovalInput,
  type CommentReplyAuditAction,
  type CommentReplyAuditEntry,
  type CommentReplyBatchResult,
  type CommentReplyDecision,
  type CommentReplyOutboxEvent,
  type CommentReplyOutboxEventType,
  type CommentReplyPlatform,
  type IncomingCommentItem,
  type ProcessCommentRepliesCommand,
  type ProcessedCommentOutcome,
} from "./types.js";
