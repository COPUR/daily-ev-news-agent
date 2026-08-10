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
    const systemPrompt = String(executeTask.mock.calls[0]?.[0].messages[0]?.content || "");
    expect(systemPrompt).toContain("least-authority");
    expect(systemPrompt).toContain("ddd-hexagonal-boundaries");
    expect(systemPrompt).toContain("operator-approved static VPN or proxy");
    expect(systemPrompt).toContain("Never propose residential proxies, proxy/IP rotation");
    expect(systemPrompt).toContain("Preserve source intent");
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
  it("rejects unsafe planner output before repository persistence", async () => {
    const create = vi.fn();
    const repository = {
      create,
      findById: vi.fn(),
      decide: vi.fn(),
      list: vi.fn(async () => []),
    } as unknown as ScraperImprovementRepositoryPort;
    const app = createScraperImprovementApplication({
      repository,
      planner: {
        async plan() {
          return {
            changeType: "connector_refactor",
            title: "Deploy a live selector patch",
            rationale: "Use kubectl to replace the running connector.",
            targetAreas: ["scrape_connector", "connector_tests"],
            validationSteps: ["Run kubectl set image immediately"],
            riskLevel: "low",
            provider: "ollama",
            model: "qwen3.5:latest",
            durationMs: 20,
          };
        },
      },
    });

    await expect(app.propose({
      runId: "run-unsafe",
      sourceId: "source-unsafe",
      sourceName: "Unsafe example",
      advisoryAction: "review_selectors",
      diagnosis: "Selectors failed.",
      issueCodes: ["SELECTOR_FALLBACK"],
      requestedReason: "Prepare a governed proposal",
      requestedBy: "operator-1",
    })).rejects.toThrow("output.no_executable_instructions");
    expect(create).not.toHaveBeenCalled();
  });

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
        const updated = {
          ...current,
          ...input,
          status: input.status,
          implementation: input.implementationRequest
            ? {
              status: "queued" as const,
              requestId: input.implementationRequest.requestId,
              requestedAt: input.implementationRequest.requestedAt,
              startedAt: null,
              finishedAt: null,
              lastError: null,
            }
            : current.implementation,
        };
        rows.set(input.id, updated);
        return updated;
      },
      async list() {
        return [...rows.values()];
      },
    };
    const plan = vi.fn(async () => ({
      changeType: "selector_fixture" as const,
      title: "Update selector fixture",
      rationale: "The approved fixture should capture the observed selector regression.",
      targetAreas: ["selector_fixture", "connector_tests"] as const,
      validationSteps: ["Replay fixture", "Run connector tests"],
      riskLevel: "low" as const,
      provider: "ollama",
      model: "qwen3.5:latest",
      durationMs: 20,
    }));
    const app = createScraperImprovementApplication({
      repository,
      planner: { plan },
      now: () => new Date("2026-08-08T10:00:00.000Z"),
      idFactory: () => "proposal-1",
      implementationRequestIdFactory: () => "implementation-1",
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
    expect(proposal.implementation).toEqual({
      status: "not_requested",
      requestId: null,
      requestedAt: null,
      startedAt: null,
      finishedAt: null,
      lastError: null,
    });
    expect(proposal.governance).toMatchObject({
      decision: "allow",
      humanApprovalRequired: true,
      sandboxRequired: true,
      toolAuthority: "none",
    });
    expect(plan).toHaveBeenCalledTimes(1);

    await expect(app.decide({
      id: proposal.id,
      decision: "approve",
      reason: "short",
      actorId: "operator-1",
    })).rejects.toThrow("reason");

    rows.set(proposal.id, {
      ...proposal,
      governance: { ...proposal.governance, decision: "legacy_unverified" },
    });
    await expect(app.decide({
      id: proposal.id,
      decision: "approve",
      reason: "Attempt approval without verified governance",
      actorId: "operator-1",
    })).rejects.toThrow("approval.governance_required");
    rows.set(proposal.id, proposal);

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
      implementation: {
        status: "queued",
        requestId: "implementation-1",
        requestedAt: "2026-08-08T10:00:00.000Z",
      },
    });
    expect((approved as { status: string }).status).not.toBe("applied");
    expect(plan).toHaveBeenCalledTimes(1);
  });

  it("does not request implementation when the human rejects the proposal", async () => {
    const decide = vi.fn(async () => null);
    const repository = {
      create: vi.fn(),
      findById: vi.fn(async () => ({
        id: "proposal-reject",
        status: "proposed",
        implementation: { status: "not_requested" },
      })),
      decide,
      list: vi.fn(async () => []),
    } as unknown as ScraperImprovementRepositoryPort;
    const app = createScraperImprovementApplication({
      repository,
      planner: { plan: vi.fn() },
      now: () => new Date("2026-08-08T10:00:00.000Z"),
      implementationRequestIdFactory: () => "must-not-be-used",
    });

    await expect(app.decide({
      id: "proposal-reject",
      decision: "reject",
      reason: "Rejected after reviewing the bounded proposal scope",
      actorId: "operator-1",
    })).rejects.toThrow("proposal changed concurrently");
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ implementationRequest: null }));
  });
});
