import { describe, expect, it } from "vitest";
import type { ScraperImprovementProposal } from "../src/services/scraperImprovement/application.js";
import {
  buildScraperImprovementWorkflow,
  summarizeScraperImprovementWorkflows,
} from "../src/services/scraperImprovement/workflow.js";
import { SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY } from "../src/services/scraperImprovement/governance.js";

function proposal(status: ScraperImprovementProposal["status"]): ScraperImprovementProposal {
  return {
    id: "proposal-1",
    runId: "run-1",
    sourceId: "source-1",
    sourceName: "Example",
    advisoryAction: "review_selectors",
    diagnosis: "Selector fallback failed.",
    issueCodes: ["SELECTOR_FALLBACK"],
    requestedReason: "Prepare a governed fixture-backed proposal",
    requestedBy: "operator-1",
    status,
    changeType: "selector_fixture",
    title: "Refresh approved selector fixture",
    rationale: "The deterministic selector evidence requires fixture validation.",
    targetAreas: ["selector_fixture", "connector_tests"],
    validationSteps: ["Replay approved fixture", "Run focused connector tests"],
    riskLevel: "low",
    provider: "ollama",
    model: "qwen3.8:latest",
    durationMs: 12,
    governance: {
      policyVersion: SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.version,
      decision: "allow",
      principlesApplied: ["least-authority"],
      skillsetsApplied: ["fixture-driven-tdd"],
      checks: [{ id: "authority.tool_free", passed: true, detail: "No tools." }],
      humanApprovalRequired: true,
      sandboxRequired: true,
      toolAuthority: "none",
    },
    implementation: {
      status: status === "approved_for_sandbox" ? "queued" : "not_requested",
      requestId: status === "approved_for_sandbox" ? "implementation-1" : null,
      requestedAt: status === "approved_for_sandbox" ? "2026-08-09T05:05:00.000Z" : null,
      startedAt: null,
      finishedAt: null,
      lastError: null,
    },
    createdAt: "2026-08-09T05:00:00.000Z",
    decidedAt: status === "proposed" ? null : "2026-08-09T05:05:00.000Z",
    decidedBy: status === "proposed" ? null : "operator-2",
    decisionReason: status === "proposed" ? null : "Reasoned human decision for workflow testing",
  };
}

describe("scraper improvement workflow projection", () => {
  it("waits for a human decision while execution remains unavailable", () => {
    const workflow = buildScraperImprovementWorkflow(proposal("proposed"));

    expect(workflow).toMatchObject({
      state: "awaiting_human_review",
      currentStageId: "human_review",
      qwenReviewMode: "proposal_only",
      qwenReviewRequiredAfterHumanDecision: false,
      canApproveForSandbox: true,
      canExecuteSandboxTests: false,
      canDeploy: false,
    });
    expect(workflow.stages.find((stage) => stage.id === "human_review")?.status).toBe("current");
    expect(workflow.stages.find((stage) => stage.id === "sandbox_testing")?.status).toBe("pending");
    expect(workflow.stages.find((stage) => stage.id === "deployment")?.status).toBe("blocked");
  });

  it("marks approved proposals sandbox-eligible without adding an executor", () => {
    const workflow = buildScraperImprovementWorkflow(proposal("approved_for_sandbox"));

    expect(workflow).toMatchObject({
      state: "implementation_queued",
      currentStageId: "implementation",
      qwenReviewMode: "proposal_only",
      qwenReviewRequiredAfterHumanDecision: false,
      canApproveForSandbox: false,
      canExecuteSandboxTests: false,
      implementationRequested: true,
      canDeploy: false,
    });
    expect(workflow.stages.find((stage) => stage.id === "implementation")?.status).toBe("current");
  });

  it("blocks downstream stages after rejection or an unverified governance snapshot", () => {
    const rejected = buildScraperImprovementWorkflow(proposal("rejected"));
    const unverifiedProposal = proposal("proposed");
    unverifiedProposal.governance.decision = "legacy_unverified";
    const unverified = buildScraperImprovementWorkflow(unverifiedProposal);

    expect(rejected.state).toBe("rejected");
    expect(rejected.stages.find((stage) => stage.id === "sandbox_testing")?.status).toBe("blocked");
    expect(unverified).toMatchObject({
      state: "governance_blocked",
      currentStageId: "governance",
      canApproveForSandbox: false,
      canExecuteSandboxTests: false,
      canDeploy: false,
    });
  });

  it("invalidates approvals made under an older governance policy", () => {
    const stale = proposal("approved_for_sandbox");
    stale.governance.policyVersion = "2026-08-09.1";

    expect(buildScraperImprovementWorkflow(stale)).toMatchObject({
      state: "governance_blocked",
      currentStageId: "governance",
      canApproveForSandbox: false,
      canExecuteSandboxTests: false,
      canDeploy: false,
    });
  });

  it("projects a non-circumventing source continuity guard for access failures", () => {
    const accessBlocked = proposal("proposed");
    accessBlocked.issueCodes = ["ACCESS_BLOCKED", "EMPTY_RESULT"];

    expect(buildScraperImprovementWorkflow(accessBlocked).sourceContinuity).toEqual({
      required: true,
      preserveSource: true,
      accessCircumventionAllowed: false,
      approvedAlternativesOnly: true,
      allowedChannels: ["official_rss", "official_api", "official_newsletter", "approved_syndication"],
    });
  });

  it("summarizes operator workload and unavailable execution capabilities", () => {
    const workflows = [
      buildScraperImprovementWorkflow(proposal("proposed")),
      buildScraperImprovementWorkflow({ ...proposal("approved_for_sandbox"), id: "proposal-2" }),
      buildScraperImprovementWorkflow({ ...proposal("rejected"), id: "proposal-3" }),
    ];

    expect(summarizeScraperImprovementWorkflows(workflows, {
      proposalGenerationEnabled: true,
      implementationDispatcherAvailable: true,
    })).toEqual({
      total: 3,
      awaitingHumanReview: 1,
      sandboxEligible: 1,
      implementationQueued: 1,
      rejected: 1,
      governanceBlocked: 0,
      continuityRequired: 0,
      proposalGenerationEnabled: true,
      qwenReauditAfterDecision: false,
      implementationQueueAvailable: true,
      implementationDispatcherAvailable: true,
      sandboxExecutorAvailable: false,
      deploymentExecutorAvailable: false,
    });
  });
});
