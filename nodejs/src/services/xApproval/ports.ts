import type { XPostRewriteResult } from "../newsPublishing/ports.js";
import type { XPublishingPreflight } from "../newsPublishing/ports.js";
import type { XApprovalCandidate, XApprovalDraft, XApprovalStatus } from "./types.js";

export interface XApprovalRepositoryPort {
  findTeslaCandidates(input: { since: Date; until: Date; limit: number }): Promise<XApprovalCandidate[]>;
  findByArticle(input: { articleId: string; language: "en" | "tr" }): Promise<XApprovalDraft | null>;
  createPendingDraft(input: {
    workflowId: string;
    candidate: XApprovalCandidate;
    language: "en" | "tr";
    rewrite: XPostRewriteResult;
    requestedBy: string;
    requestedAt: Date;
  }): Promise<{ draft: XApprovalDraft; created: boolean }>;
  listDrafts(input: { since: Date; status?: XApprovalStatus; limit: number }): Promise<XApprovalDraft[]>;
  findById(id: string): Promise<XApprovalDraft | null>;
  decide(input: {
    id: string;
    decision: "approve" | "reject";
    reviewer: string;
    note: string | null;
    decidedAt: Date;
    confirmationSha256: string;
  }): Promise<XApprovalDraft>;
  activateForPublishing(input: {
    id: string;
    contentHash: string;
    actor: string;
    account: string;
    confirmedAt: Date;
    confirmationSha256: string;
  }): Promise<XApprovalDraft>;
  markPosted(
    id: string,
    result: { tweetId: string; url: string; postedAt: string },
    updatedAt: Date,
  ): Promise<XApprovalDraft>;
  markFailed(
    id: string,
    status: "failed" | "uncertain",
    error: string,
    updatedAt: Date,
  ): Promise<XApprovalDraft>;
}

export interface XApprovalPublishingPort {
  preflight(): Promise<XPublishingPreflight>;
  post(text: string): Promise<{ tweetId: string; url: string; postedAt: string }>;
}
