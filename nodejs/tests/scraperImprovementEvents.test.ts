import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import type { ScraperImprovementProposal } from "../src/services/scraperImprovement/application.js";
import {
  buildScraperImprovementImplementationRequestedEvent,
  SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC,
} from "../src/services/scraperImprovement/events.js";
import { SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY } from "../src/services/scraperImprovement/governance.js";

function proposal(): ScraperImprovementProposal {
  return {
    id: "proposal-1",
    runId: "run-1",
    sourceId: "source-1",
    sourceName: "Example",
    advisoryAction: "review_selectors",
    diagnosis: "Sensitive diagnostic that must not cross the event boundary.",
    issueCodes: ["SELECTOR_FALLBACK"],
    requestedReason: "Operator notes that must stay in the proposal ledger.",
    requestedBy: "operator-1",
    status: "approved_for_sandbox",
    changeType: "selector_fixture",
    title: "Refresh fixture",
    rationale: "Fixture replay is required.",
    targetAreas: ["selector_fixture", "connector_tests"],
    validationSteps: ["Replay fixture"],
    riskLevel: "low",
    provider: "ollama",
    model: "qwen3.5:latest",
    durationMs: 10,
    governance: {
      policyVersion: SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.version,
      decision: "allow",
      principlesApplied: [],
      skillsetsApplied: [],
      checks: [{ id: "authority.tool_free", passed: true, detail: "No tools" }],
      humanApprovalRequired: true,
      sandboxRequired: true,
      toolAuthority: "none",
    },
    implementation: {
      status: "queued",
      requestId: "implementation-1",
      requestedAt: "2026-08-09T10:00:00.000Z",
      startedAt: null,
      finishedAt: null,
      lastError: null,
    },
    createdAt: "2026-08-09T09:00:00.000Z",
    decidedAt: "2026-08-09T10:00:00.000Z",
    decidedBy: "operator-2",
    decisionReason: "Approved for bounded direct implementation",
  };
}

describe("scraper improvement implementation event", () => {
  it("uses a stable aggregate key and a data-minimized versioned contract", () => {
    const event = buildScraperImprovementImplementationRequestedEvent(proposal(), {
      requestId: "implementation-1",
      requestedAt: "2026-08-09T10:00:00.000Z",
      requestedBy: "operator-2",
      proposalId: "proposal-1",
      correlationId: "scraper-improvement:proposal-1",
    });

    expect(event).toMatchObject({
      topic: SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC,
      key: "proposal-1",
      aggregateId: "proposal-1",
      idempotencyKey: "scraper-improvement:proposal-1:implementation:v1",
      payload: {
        proposalId: "proposal-1",
        implementationRequestId: "implementation-1",
        changeType: "selector_fixture",
        targetAreas: ["selector_fixture", "connector_tests"],
        approvedBy: "operator-2",
        policyVersion: SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.version,
      },
    });
    expect(JSON.stringify(event)).not.toContain("Sensitive diagnostic");
    expect(JSON.stringify(event)).not.toContain("Operator notes");
    expect(JSON.stringify(event)).not.toContain("qwen3.5");
  });

  it("rejects a request bound to another proposal", () => {
    expect(() => buildScraperImprovementImplementationRequestedEvent(proposal(), {
      requestId: "implementation-2",
      requestedAt: "2026-08-09T10:00:00.000Z",
      requestedBy: "operator-2",
      proposalId: "proposal-other",
      correlationId: "scraper-improvement:proposal-other",
    })).toThrow("identity mismatch");
  });

  it("persists approval and outbox delivery in the same MongoDB transaction", () => {
    const repositorySource = fs.readFileSync(
      path.resolve(process.cwd(), "src/infrastructure/mongodb/scraperImprovementRepository.ts"),
      "utf8",
    );

    expect(repositorySource).toContain("return withMongoTransaction(async (session)");
    expect(repositorySource).toMatch(/ScraperImprovementProposalModel\.findOneAndUpdate[\s\S]*\{ new: true, session \}/);
    expect(repositorySource).toMatch(/EventOutboxModel\.create\([\s\S]*\], \{ session \}\)/);
    expect(repositorySource).not.toContain("EventOutboxRepository");
  });
});
