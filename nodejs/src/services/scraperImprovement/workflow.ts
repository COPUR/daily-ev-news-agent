import type { ScraperImprovementProposal } from "./application.js";
import { SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY } from "./governance.js";
import { sourceContinuityProjection } from "../ingestion/sourceContinuity.js";

export type ScraperImprovementWorkflowStageId =
  | "advisory_evidence"
  | "qwen_plan"
  | "governance"
  | "human_review"
  | "sandbox_testing"
  | "implementation"
  | "deployment";

export type ScraperImprovementWorkflowStageStatus =
  | "completed"
  | "current"
  | "pending"
  | "eligible"
  | "blocked"
  | "rejected";

export type ScraperImprovementWorkflowStage = {
  id: ScraperImprovementWorkflowStageId;
  label: string;
  status: ScraperImprovementWorkflowStageStatus;
  detail: string;
};

export type ScraperImprovementWorkflow = {
  proposalId: string;
  state: "awaiting_human_review" | "sandbox_eligible" | "implementation_queued" | "implementation_running" | "implementation_succeeded" | "implementation_failed" | "rejected" | "governance_blocked" | "closed_no_change";
  currentStageId: ScraperImprovementWorkflowStageId;
  stages: ScraperImprovementWorkflowStage[];
  validationStepCount: number;
  sourceContinuity: ReturnType<typeof sourceContinuityProjection>;
  qwenReviewMode: "proposal_only";
  qwenReviewRequiredAfterHumanDecision: false;
  canApproveForSandbox: boolean;
  canExecuteSandboxTests: false;
  implementationRequested: boolean;
  canDeploy: false;
};

export type ScraperImprovementWorkflowSummary = {
  total: number;
  awaitingHumanReview: number;
  sandboxEligible: number;
  implementationQueued: number;
  rejected: number;
  governanceBlocked: number;
  continuityRequired: number;
  proposalGenerationEnabled: boolean;
  qwenReauditAfterDecision: false;
  implementationQueueAvailable: true;
  implementationDispatcherAvailable: boolean;
  sandboxExecutorAvailable: false;
  deploymentExecutorAvailable: false;
};

function stage(
  id: ScraperImprovementWorkflowStageId,
  label: string,
  status: ScraperImprovementWorkflowStageStatus,
  detail: string,
): ScraperImprovementWorkflowStage {
  return { id, label, status, detail };
}

function governanceAllowsReview(proposal: ScraperImprovementProposal): boolean {
  const governance = proposal.governance;
  const checks = Array.isArray(governance?.checks) ? governance.checks : [];
  return governance?.decision === "allow"
    && governance.policyVersion === SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.version
    && governance.toolAuthority === "none"
    && governance.humanApprovalRequired === true
    && checks.length > 0
    && checks.every((check) => check.passed === true);
}

export function buildScraperImprovementWorkflow(proposal: ScraperImprovementProposal): ScraperImprovementWorkflow {
  const governanceAllowed = governanceAllowsReview(proposal);
  const rejected = proposal.status === "rejected";
  const approved = proposal.status === "approved_for_sandbox";
  const noChange = proposal.changeType === "no_change";
  const implementationStatus = proposal.implementation?.status || "not_requested";
  const implementationRequested = implementationStatus !== "not_requested";
  const sourceContinuity = sourceContinuityProjection(Array.isArray(proposal.issueCodes) ? proposal.issueCodes : []);

  let state: ScraperImprovementWorkflow["state"] = "awaiting_human_review";
  let currentStageId: ScraperImprovementWorkflowStageId = "human_review";
  if (!governanceAllowed) {
    state = "governance_blocked";
    currentStageId = "governance";
  } else if (rejected) {
    state = "rejected";
    currentStageId = "human_review";
  } else if (approved && noChange) {
    state = "closed_no_change";
    currentStageId = "sandbox_testing";
  } else if (approved && implementationStatus === "queued") {
    state = "implementation_queued";
    currentStageId = "implementation";
  } else if (approved && implementationStatus === "running") {
    state = "implementation_running";
    currentStageId = "implementation";
  } else if (approved && implementationStatus === "succeeded") {
    state = "implementation_succeeded";
    currentStageId = "deployment";
  } else if (approved && implementationStatus === "failed") {
    state = "implementation_failed";
    currentStageId = "implementation";
  } else if (approved) {
    state = "sandbox_eligible";
    currentStageId = "sandbox_testing";
  }

  const humanStatus: ScraperImprovementWorkflowStageStatus = !governanceAllowed
    ? "blocked"
    : rejected ? "rejected" : approved ? "completed" : "current";
  const sandboxStatus: ScraperImprovementWorkflowStageStatus = !governanceAllowed || rejected
    ? "blocked"
    : approved ? noChange ? "completed" : "eligible" : "pending";

  return {
    proposalId: proposal.id,
    state,
    currentStageId,
    validationStepCount: Array.isArray(proposal.validationSteps) ? proposal.validationSteps.length : 0,
    sourceContinuity,
    qwenReviewMode: "proposal_only",
    qwenReviewRequiredAfterHumanDecision: false,
    canApproveForSandbox: governanceAllowed && proposal.status === "proposed",
    canExecuteSandboxTests: false,
    implementationRequested,
    canDeploy: false,
    stages: [
      stage("advisory_evidence", "Advisory evidence", "completed", "Persisted deterministic run evidence was loaded server-side."),
      stage("qwen_plan", "Qwen plan", "completed", `Tool-free plan produced by ${proposal.model || proposal.provider || "configured model"}.`),
      stage(
        "governance",
        "Governance gate",
        governanceAllowed ? "completed" : "blocked",
        governanceAllowed
          ? `Policy ${proposal.governance.policyVersion} passed all persisted checks.`
          : `Policy snapshot is missing, stale, unverified, or contains failed checks; policy ${SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.version} review is required.`,
      ),
      stage(
        "human_review",
        "Human review",
        humanStatus,
        rejected
          ? "A reasoned rejection was recorded."
          : approved ? "A reasoned human approval for isolated testing was recorded." : "A reasoned approve-or-reject decision is required.",
      ),
      stage(
        "sandbox_testing",
        "Sandbox testing",
        sandboxStatus,
        noChange && approved
          ? "No mutation was proposed; no sandbox execution is required."
          : approved
            ? "Eligible only. No sandbox executor exists in this phase; the validation specification is reviewable below."
            : "Testing remains unavailable until governance and human review are complete.",
      ),
      stage(
        "implementation",
        "Direct implementation",
        !governanceAllowed || rejected
          ? "blocked"
          : implementationStatus === "succeeded"
            ? "completed"
            : implementationRequested ? "current" : "pending",
        implementationStatus === "queued"
          ? "The human-approved request was persisted atomically and queued through the transactional outbox. No Qwen re-audit is performed."
          : implementationStatus === "running"
            ? "The bounded implementation worker is processing the approved request without a second model review."
            : implementationStatus === "succeeded"
              ? "The approved implementation completed and retained its audit trail."
              : implementationStatus === "failed"
                ? `Implementation failed: ${proposal.implementation?.lastError || "no diagnostic was recorded"}`
                : "Implementation is requested only after a reasoned human approval.",
      ),
      stage("deployment", "Deployment", "blocked", "Deployment and hot replacement require a separate ADR, sandbox evidence, and human approval."),
    ],
  };
}

export function summarizeScraperImprovementWorkflows(
  workflows: ScraperImprovementWorkflow[],
  options: { proposalGenerationEnabled: boolean; implementationDispatcherAvailable?: boolean },
): ScraperImprovementWorkflowSummary {
  return {
    total: workflows.length,
    awaitingHumanReview: workflows.filter((workflow) => workflow.state === "awaiting_human_review").length,
    sandboxEligible: workflows.filter((workflow) => workflow.state === "sandbox_eligible" || workflow.state.startsWith("implementation_")).length,
    implementationQueued: workflows.filter((workflow) => workflow.state === "implementation_queued").length,
    rejected: workflows.filter((workflow) => workflow.state === "rejected").length,
    governanceBlocked: workflows.filter((workflow) => workflow.state === "governance_blocked").length,
    continuityRequired: workflows.filter((workflow) => workflow.sourceContinuity.required).length,
    proposalGenerationEnabled: options.proposalGenerationEnabled,
    qwenReauditAfterDecision: false,
    implementationQueueAvailable: true,
    implementationDispatcherAvailable: options.implementationDispatcherAvailable === true,
    sandboxExecutorAvailable: false,
    deploymentExecutorAvailable: false,
  };
}
