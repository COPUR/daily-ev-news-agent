export const X_APPROVAL_STATUSES = [
  "pending_approval",
  "approved",
  "rejected",
  "posting",
  "posted",
  "failed",
  "uncertain",
] as const;
export type XApprovalStatus = typeof X_APPROVAL_STATUSES[number];

export type XApprovalCandidate = {
  articleId: string;
  title: string;
  summary: string;
  fullText: string | null;
  extractedFacts: Record<string, unknown> | null;
  entities: Record<string, unknown> | null;
  url: string;
  topic: string;
  publishedAt: Date;
};

export type XApprovalDraft = {
  id: string;
  articleId: string;
  language: "en" | "tr";
  sourceTitle: string;
  sourceUrl: string;
  sourcePublishedAt: string | null;
  rewrittenText: string;
  mediaUrl: string | null;
  agentProvider: string;
  agentModel: string;
  agentMode: string;
  contentHash: string;
  status: XApprovalStatus;
  xPostId: string | null;
  xPostUrl: string | null;
  postedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PrepareXApprovalResult = {
  workflowId: string;
  requestedAt: string;
  hours: number;
  candidateCount: number;
  createdCount: number;
  existingCount: number;
  failedCount: number;
  drafts: XApprovalDraft[];
};
