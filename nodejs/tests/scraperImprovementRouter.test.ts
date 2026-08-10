import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createScraperImprovementsRouter } from "../src/routes/scraperImprovements.js";
import type { ScraperImprovementApplication } from "../src/services/scraperImprovement/index.js";
import { ScraperImprovementPolicyError } from "../src/services/scraperImprovement/governance.js";

function fakeApplication() {
  return {
    propose: vi.fn(),
    proposeFromRun: vi.fn(async (input) => ({ id: "proposal-1", status: "proposed", ...input })),
    decide: vi.fn(async (input) => ({
      id: input.id,
      status: input.decision === "approve" ? "approved_for_sandbox" : "rejected",
      decidedBy: input.actorId,
      decisionReason: input.reason,
    })),
    list: vi.fn(async () => []),
  } as unknown as ScraperImprovementApplication;
}

describe("scraper improvement routes", () => {
  it("marks the dynamic proposal ledger as non-cacheable", async () => {
    const application = fakeApplication();
    const app = express();
    app.use(createScraperImprovementsRouter({
      application,
      mutationsEnabled: true,
      implementationDispatcherAvailable: true,
    }));

    const response = await request(app).get("/scraper-improvements/proposals/page?limit=20&offset=0");

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("returns deterministic workflow stages and capability summary", async () => {
    const application = fakeApplication();
    vi.mocked(application.list).mockResolvedValue([{
      id: "proposal-1",
      status: "proposed",
      changeType: "selector_fixture",
      governance: {
        policyVersion: "2026-08-09.3",
        decision: "allow",
        toolAuthority: "none",
        humanApprovalRequired: true,
        sandboxRequired: true,
        checks: [{ id: "authority.tool_free", passed: true, detail: "No tools" }],
      },
      validationSteps: ["Replay fixture"],
      issueCodes: ["ACCESS_BLOCKED"],
    } as any]);
    const app = express();
    app.use(createScraperImprovementsRouter({
      application,
      mutationsEnabled: true,
      implementationDispatcherAvailable: true,
    }));

    const response = await request(app).get("/scraper-improvements/proposals/page?limit=20&offset=0");

    expect(response.status).toBe(200);
    expect(response.body.items[0].workflow).toMatchObject({
      state: "awaiting_human_review",
      currentStageId: "human_review",
      qwenReviewMode: "proposal_only",
      qwenReviewRequiredAfterHumanDecision: false,
      canExecuteSandboxTests: false,
      canDeploy: false,
    });
    expect(response.body.workflowSummary).toMatchObject({
      total: 1,
      awaitingHumanReview: 1,
      proposalGenerationEnabled: true,
      qwenReauditAfterDecision: false,
      implementationQueueAvailable: true,
      implementationDispatcherAvailable: true,
      sandboxExecutorAvailable: false,
      deploymentExecutorAvailable: false,
      continuityRequired: 1,
    });
    expect(response.body.items[0].workflow.sourceContinuity).toMatchObject({
      required: true,
      preserveSource: true,
      accessCircumventionAllowed: false,
    });
  });

  it("uses the authenticated subject for proposal and decision audit", async () => {
    const application = fakeApplication();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.oauth = { subject: "oauth-operator" } as any;
      next();
    });
    app.use(createScraperImprovementsRouter({ application, mutationsEnabled: true }));

    const proposal = await request(app).post("/scraper-improvements/proposals/from-run").send({
      runId: "run-1",
      sourceId: "source-1",
      reason: "Prepare isolated fixture validation",
      requestedBy: "spoofed-user",
    });
    expect(proposal.status).toBe(201);
    expect(application.proposeFromRun).toHaveBeenCalledWith(expect.objectContaining({ requestedBy: "oauth-operator" }));

    const decision = await request(app).patch("/scraper-improvements/proposals/proposal-1/decision").send({
      decision: "approve",
      reason: "Approved for sandbox replay and tests only",
      actorId: "spoofed-user",
    });
    expect(decision.status).toBe(200);
    expect(decision.body.status).toBe("approved_for_sandbox");
    expect(application.decide).toHaveBeenCalledWith(expect.objectContaining({ actorId: "oauth-operator" }));
  });

  it("enforces the deterministic mutation kill switch", async () => {
    const application = fakeApplication();
    const app = express();
    app.use(express.json());
    app.use(createScraperImprovementsRouter({ application, mutationsEnabled: false }));

    const response = await request(app).post("/scraper-improvements/proposals/from-run").send({
      runId: "run-1",
      sourceId: "source-1",
      reason: "Should remain disabled",
    });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe("scraper_improvement_disabled");
    expect(application.proposeFromRun).not.toHaveBeenCalled();
  });

  it("returns a fail-closed policy rejection without persisting a proposal", async () => {
    const application = fakeApplication();
    vi.mocked(application.proposeFromRun).mockRejectedValue(
      new ScraperImprovementPolicyError(["output.no_executable_instructions"]),
    );
    const app = express();
    app.use(express.json());
    app.use(createScraperImprovementsRouter({ application, mutationsEnabled: true }));

    const response = await request(app).post("/scraper-improvements/proposals/from-run").send({
      runId: "run-1",
      sourceId: "source-1",
      reason: "Prepare a governed fixture-backed proposal",
    });

    expect(response.status).toBe(422);
    expect(response.body).toEqual({
      code: "scraper_improvement_policy_rejected",
      detail: "scraper improvement policy rejected by clauses: output.no_executable_instructions",
    });
  });
});
