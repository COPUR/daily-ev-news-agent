import { describe, expect, it, vi } from "vitest";
import type { LlmGatewayPort, LlmGatewayTaskRequest } from "../src/services/llmGateway/index.js";
import {
  createScraperImprovementApplication,
  type ScraperImprovementProposal,
  type ScraperImprovementRepositoryPort,
} from "../src/services/scraperImprovement/application.js";
import { planScraperImprovementWithLlm } from "../src/services/scraperImprovement/planner.js";

describe("scraper improvement planner", () => {
  it("uses a tool-free bounded task and only accepts allowlisted target areas", async () => {
    const executeTask = vi.fn(async (_request: LlmGatewayTaskRequest) => ({
      provider: "ollama" as const,
      endpointUrl: "http://host.docker.internal:11434",
      model: "qwen3.5:latest",
      durationMs: 42,
      request: {},
      response: {},
      content: JSON.stringify({
        change_type: "connector_refactor",
        title: "Harden selector fallback",
        rationale: "Repeated selector failures indicate the fallback chain needs a fixture-backed update.",
        target_areas: ["scrape_connector", "connector_tests", "shell", "kubernetes"],
        validation_steps: ["Replay approved HTML fixtures", "Run focused connector tests"],
        risk_level: "medium",
      }),
      reasoning: null,
      task: { id: "scraper.improvement.proposal.v1", toolMode: "none" as const, allowedToolNames: [] },
    }));

    const plan = await planScraperImprovementWithLlm({
      runId: "run-1",
      sourceId: "source-1",
      sourceName: "Example",
      advisoryAction: "review_selectors",
      diagnosis: "Token sk-secret-value appeared near selector diagnostics.",
      issueCodes: ["SELECTOR_FALLBACK", "EMPTY_RESULT"],
      requestedReason: "Create a fixture-backed proposal",
    }, {
      gateway: { executeTask } as Pick<LlmGatewayPort, "executeTask">,
      provider: "ollama",
      endpointUrl: "http://host.docker.internal:11434",
      model: "qwen3.5:latest",
      timeoutMs: 60_000,
    });

    expect(executeTask).toHaveBeenCalledTimes(1);
    expect(executeTask.mock.calls[0]?.[0]).toMatchObject({
      task: { id: "scraper.improvement.proposal.v1", toolMode: "none" },
      format: "json",
      thinking: false,
      temperature: 0,
      maxTokens: 500,
    });
    expect(JSON.stringify(executeTask.mock.calls[0]?.[0].messages)).not.toContain("sk-secret-value");
    expect(plan.targetAreas).toEqual(["scrape_connector", "connector_tests"]);
    expect(plan).toMatchObject({
      changeType: "connector_refactor",
      riskLevel: "medium",
      provider: "ollama",
      model: "qwen3.5:latest",
    });
  });
});

describe("scraper improvement application", () => {
  it("requires an audited human decision and never marks a proposal applied", async () => {
    const rows = new Map<string, ScraperImprovementProposal>();
    const repository: ScraperImprovementRepositoryPort = {
      async create(proposal) {
        rows.set(proposal.id, proposal);
        return proposal;
      },
      async findById(id) {
        return rows.get(id) ?? null;
      },
      async decide(input) {
        const current = rows.get(input.id);
        if (!current || current.status !== "proposed") return null;
        const updated = { ...current, ...input, status: input.status };
        rows.set(input.id, updated);
        return updated;
      },
      async list() {
        return [...rows.values()];
      },
    };
    const app = createScraperImprovementApplication({
      repository,
      planner: {
        async plan() {
          return {
            changeType: "selector_fixture",
            title: "Update selector fixture",
            rationale: "The approved fixture should capture the observed selector regression.",
            targetAreas: ["selector_fixture", "connector_tests"],
            validationSteps: ["Replay fixture", "Run connector tests"],
            riskLevel: "low",
            provider: "ollama",
            model: "qwen3.5:latest",
            durationMs: 20,
          };
        },
      },
      now: () => new Date("2026-08-08T10:00:00.000Z"),
      idFactory: () => "proposal-1",
    });

    const proposal = await app.propose({
      runId: "run-1",
      sourceId: "source-1",
      sourceName: "Example",
      advisoryAction: "review_selectors",
      diagnosis: "Selectors failed.",
      issueCodes: ["SELECTOR_FALLBACK"],
      requestedReason: "Prepare a safe selector change",
      requestedBy: "operator-1",
    });
    expect(proposal.status).toBe("proposed");

    await expect(app.decide({
      id: proposal.id,
      decision: "approve",
      reason: "short",
      actorId: "operator-1",
    })).rejects.toThrow("reason");

    const approved = await app.decide({
      id: proposal.id,
      decision: "approve",
      reason: "Approved for isolated fixture replay only",
      actorId: "operator-1",
    });
    expect(approved).toMatchObject({
      status: "approved_for_sandbox",
      decidedBy: "operator-1",
      decisionReason: "Approved for isolated fixture replay only",
    });
    expect((approved as { status: string }).status).not.toBe("applied");
  });
});
