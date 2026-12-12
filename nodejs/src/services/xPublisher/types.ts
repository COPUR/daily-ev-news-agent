export type XPublisherMode = "dry-run" | "live";

export type XPublisherCostOperation =
  | "media_init"
  | "media_append"
  | "media_finalize"
  | "media_status"
  | "post_create"
  | "post_with_url"
  | "user_read"
  | "own_post_read";

export interface XPublisherPricesUsd {
  mediaInit: number;
  mediaAppend: number;
  mediaFinalize: number;
  mediaStatus: number;
  postCreate: number;
  postWithUrl: number;
  userRead: number;
  ownPostRead: number;
}

export interface XPublisherBudgetConfig {
  enabled: boolean;
  testCapUsd: number;
  totalCapUsd: number;
  pricesUsd: XPublisherPricesUsd;
}

export interface XPublisherConfig {
  mode: XPublisherMode;
  publisherLiveEnabled: boolean;
  apiBaseUrl: string;
  timeoutMs: number;
  expectedUsername: string;
  maxMainChars: number;
  maxHashtags: number;
  maxEmoji: number;
  pollDurationMinutes: number;
  chunkBytes: number;
  mediaPollMaxAttempts: number;
  forbiddenTerms: readonly string[];
  budget: XPublisherBudgetConfig;
}

export interface XPollInput {
  question: string;
  options: readonly string[];
  durationMinutes?: number;
}

export interface XPublishPackageInput {
  actorOpId: string;
  mainText: string;
  videoBytes: Buffer;
  mediaType?: "video/mp4";
  mediaCategory?: "tweet_video";
  replyText: string;
  sourceUrl: string;
  poll?: XPollInput;
}

export interface XSpendLedgerEntry {
  scope: "test" | "total";
  operation: XPublisherCostOperation;
  costUsd: number;
  status: number;
  recordedAt: string;
}

export interface XBudgetSnapshot {
  testSpentUsd: number;
  totalSpentUsd: number;
  testCapUsd: number;
  totalCapUsd: number;
}

export interface XPublishPackageResult {
  mode: XPublisherMode;
  dryRun: boolean;
  posted: boolean;
  chunkCount: number;
  mediaId: string | null;
  mainPostId: string | null;
  replyPostId: string | null;
  pollPostId: string | null;
  estimatedCostUsd: number;
  chargedCostUsd: number;
  budgetSnapshot: XBudgetSnapshot;
}

export interface XPublicMetricsCounts {
  impressionCount: number;
  likeCount: number;
  replyCount: number;
  repostCount: number;
  quoteCount: number;
  bookmarkCount: number;
}

export interface XOwnPostMetrics {
  postId: string;
  dryRun: boolean;
  createdAt: string | null;
  publicMetrics: XPublicMetricsCounts;
  chargedCostUsd: number;
}

export interface XMediaProcessingInfo {
  state: "pending" | "in_progress" | "succeeded" | "failed";
  checkAfterSecs?: number;
}
