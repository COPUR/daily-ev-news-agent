export const CHERRY_PICK_THREAD_LIMITS = {
  maxCandidateItems: 50,
  maxThreadItems: 12,
  defaultMaxItems: 8,
  minPostChars: 280,
  maxPostChars: 1200,
  maxOutboxEvents: 256,
} as const;

export const CHERRY_PICK_DEFAULT_SUBDOMAIN_WEIGHT = 1.0;

export const CHERRY_PICK_WEIGHTS = {
  trendVelocity: 1.0,
  subdomainWeight: 4.0,
  sourceQuality: 5.0,
} as const;

export const CHERRY_PICK_FORMULA_DOC =
  "engagementScore = round6(trendVelocity * 1.0 + subdomainWeight * 4.0 + sourceQuality * 5.0), where trendVelocity >= 0, subdomainWeight in [0, 10], sourceQuality in [0, 10]";

export type CherryPickCandidateInput = {
  articleId: string;
  title: string;
  summary: string;
  sourceName: string;
  sourceUrl: string;
  subdomain?: string;
  trendVelocity: number;
  sourceQuality: number;
  hashtags?: string[];
};

export type CherryPickScoredItem = {
  rank: number;
  articleId: string;
  title: string;
  summary: string;
  sourceName: string;
  sourceUrl: string;
  subdomain: string;
  trendVelocity: number;
  subdomainWeight: number;
  sourceQuality: number;
  engagementScore: number;
  hashtags: string[];
};

export type NewsletterEditionItem = {
  position: number;
  articleId: string;
  title: string;
  summary: string;
  sourceName: string;
  sourceUrl: string;
  subdomain: string;
  engagementScore: number;
};

export type NewsletterEditionArtifact = {
  editionDate: string;
  formula: string;
  items: NewsletterEditionItem[];
};

export type XThreadPostDraft = {
  index: number;
  postType: "root" | "item";
  articleId: string | null;
  inReplyToPostIndex: number | null;
  sourceName: string | null;
  sourceUrl: string | null;
  text: string;
  charCount: number;
};

export type XThreadDraft = {
  editionDate: string;
  maxCharsPerPost: number;
  posts: XThreadPostDraft[];
};

export type HumanApprovalInput = {
  approved: boolean;
  approvedBy?: string;
  confirmationPhrase?: string;
};

export type RunCherryPickThreadCommand = {
  runId: string;
  idempotencyKey: string;
  editionDate: string;
  candidates: CherryPickCandidateInput[];
  subdomainWeights?: Record<string, number>;
  maxItems?: number;
  maxCharsPerPost?: number;
  dryRun?: boolean;
  channelEnabled?: boolean;
  humanApproval?: HumanApprovalInput;
};

export type CherryPickDispatchStatus = "dry_run_preview" | "dispatched";

export type CherryPickDispatchOutcome = {
  status: CherryPickDispatchStatus;
  dryRun: boolean;
  channelEnabled: boolean;
  approvedBy: string | null;
  publishedPostIds: string[];
  publishedUrls: string[];
};

export type CherryPickThreadResult = {
  runId: string;
  idempotencyKey: string;
  pickedItems: CherryPickScoredItem[];
  newsletter: NewsletterEditionArtifact;
  thread: XThreadDraft;
  dispatch: CherryPickDispatchOutcome;
  createdAt: string;
};

export type CherryPickOutboxEventType =
  | "den.cherrypick.thread.prepared.v1"
  | "den.cherrypick.thread.held.v1"
  | "den.cherrypick.thread.dispatched.v1";

export type CherryPickOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/cherry-pick-thread";
  type: CherryPickOutboxEventType;
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};
