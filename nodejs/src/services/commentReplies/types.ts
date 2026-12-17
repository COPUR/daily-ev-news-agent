export const COMMENT_REPLY_PLATFORMS = ["x", "youtube", "instagram", "tiktok"] as const;
export type CommentReplyPlatform = (typeof COMMENT_REPLY_PLATFORMS)[number];

export const COMMENT_REPLIES_LIMITS = {
  maxCommentsPerRun: 50,
  defaultPlatformPerRunLimit: 5,
  defaultDailyCap: 25,
  maxReplyChars: 280,
  maxAuditEntries: 500,
  maxOutboxEvents: 256,
} as const;

export const OFFICIAL_COMMENT_API_CHANNELS: Record<CommentReplyPlatform, string> = {
  x: "X API v2 POST /2/tweets (in_reply_to_tweet_id)",
  youtube: "YouTube Data API v3 comments.insert",
  instagram: "Instagram Graph API POST /{comment-id}/replies",
  tiktok: "TikTok Official API comment.reply",
};

export type CommentEscalationReason =
  | "contains_pii"
  | "prohibited_topic_financial_medical_politics"
  | "abusive_or_troll"
  | "unsafe_draft_blocked";

export type IncomingCommentItem = {
  commentId: string;
  platform: CommentReplyPlatform;
  postId: string;
  authorHandle: string;
  text: string;
  createdAt: string;
};

export type AutonomyLevel = "approval_required" | "autonomous_enabled";

export type CommentReplyApprovalInput = {
  approved: boolean;
  approvedBy?: string;
  confirmationPhrase?: string;
};

export type ProcessCommentRepliesCommand = {
  runId: string;
  idempotencyKey: string;
  comments: IncomingCommentItem[];
  dryRun?: boolean;
  autonomyLevel?: AutonomyLevel;
  enabledChannels?: Partial<Record<CommentReplyPlatform, boolean>>;
  humanApproval?: CommentReplyApprovalInput;
};

export type CommentReplyDecision =
  | "pending_approval"
  | "dispatched"
  | "escalated_to_human"
  | "rate_limited"
  | "daily_cap_reached";

export type ProcessedCommentOutcome = {
  commentId: string;
  platform: CommentReplyPlatform;
  decision: CommentReplyDecision;
  escalationReason: CommentEscalationReason | null;
  draftedReply: string | null;
  replyId: string | null;
};

export type CommentReplyBatchResult = {
  runId: string;
  idempotencyKey: string;
  dryRun: boolean;
  autonomyLevel: AutonomyLevel;
  items: ProcessedCommentOutcome[];
  createdAt: string;
};

export type CommentReplyAuditAction =
  | "drafted_pending_approval"
  | "escalated_to_human"
  | "gate_held"
  | "rate_limited"
  | "daily_cap_reached"
  | "dispatched";

export type CommentReplyAuditEntry = {
  id: string;
  runId: string;
  commentId: string | null;
  platform: CommentReplyPlatform | null;
  action: CommentReplyAuditAction;
  detail: string;
  timestamp: string;
};

export type CommentReplyOutboxEventType =
  | "den.comments.reply.prepared.v1"
  | "den.comments.reply.escalated.v1"
  | "den.comments.reply.held.v1"
  | "den.comments.reply.dispatched.v1";

export type CommentReplyOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/comment-replies";
  type: CommentReplyOutboxEventType;
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};
