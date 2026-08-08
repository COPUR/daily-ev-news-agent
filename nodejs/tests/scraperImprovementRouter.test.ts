import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createScraperImprovementsRouter } from "../src/routes/scraperImprovements.js";
import type { ScraperImprovementApplication } from "../src/services/scraperImprovement/index.js";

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
});
