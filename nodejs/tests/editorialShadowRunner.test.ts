import { describe, expect, it, vi } from "vitest";
import type { LlmGatewayPort, LlmGatewayTaskRequest, LlmGatewayTaskResponse } from "../src/services/llmGateway/index.js";
import type { PublishingEditorialShadowArticle } from "../src/services/publishing/ports.js";
import { EditorialShadowRunner } from "../src/services/editorialHarness/shadowRunner.js";
import type { EditorialHarnessLedgerPort } from "../src/services/editorialHarness/ports.js";
import { EDITORIAL_RECOMMENDATION_TASK_ID } from "../src/services/editorialHarness/contracts.js";

const article = (value: number): PublishingEditorialShadowArticle => ({
  articleId: value.toString(16).padStart(24, "0"),
  title: `Article ${value}`,
  summary: `Summary ${value}`,
  fallbackText: `Full text ${value}`,
  url: `https://example.com/${value}`,
  topic: "EV",
  language: "en",
});

function gatewayStub(): Pick<LlmGatewayPort, "executeTask"> & { executeTask: ReturnType<typeof vi.fn> } {
  return {
    executeTask: vi.fn(async (request: LlmGatewayTaskRequest): Promise<LlmGatewayTaskResponse> => ({
      provider: "local",
      endpointUrl: "http://llm.internal",
      model: "editorial-test-model",
      durationMs: 9,
      request: {},
      response: {},
      content: JSON.stringify({
        decision: "review",
        headline: "Shadow recommendation",
        summary: "The supplied source supports a review recommendation.",
        rationale: "The source is relevant to the EV audience.",
        evidenceQuotes: [String((request.messages[1]?.content || "").match(/Summary: ([^\n]+)/)?.[1] || "")],
        citedSourceUrls: [String((request.messages[1]?.content || "").match(/Source URL: (https?:\/\/\S+)/)?.[1] || "")],
        confidence: 0.8,
      }),
      reasoning: null,
      task: {
        id: EDITORIAL_RECOMMENDATION_TASK_ID,
        toolMode: "none",
        allowedToolNames: [],
      },
    })),
  };
}

function ledgerStub(): EditorialHarnessLedgerPort & { startRun: ReturnType<typeof vi.fn> } {
  return {
    startRun: vi.fn(async () => ({ id: "harness-run-1", startedAt: new Date() })),
    appendStep: vi.fn(async () => undefined),
    completeRun: vi.fn(async () => undefined),
    failRun: vi.fn(async () => undefined),
    recordEvaluation: vi.fn(async () => undefined),
  };
}

describe("EditorialShadowRunner", () => {
  it("does not call a provider while shadow mode is disabled", async () => {
    const gateway = gatewayStub();
    const ledger = ledgerStub();
    const runner = new EditorialShadowRunner(gateway, ledger, () => ({
      mode: "disabled",
      provider: "local",
      timeoutMs: 1_000,
      maxArticles: 1,
      circuitFailureThreshold: 3,
      circuitCooldownMs: 60_000,
    }));

    await runner.observe({ pipelineRunId: "pipeline-1", articles: [article(1)] });

    expect(gateway.executeTask).not.toHaveBeenCalled();
    expect(ledger.startRun).not.toHaveBeenCalled();
  });

  it("observes only the configured bounded selection and links it to the pipeline run", async () => {
    const gateway = gatewayStub();
    const ledger = ledgerStub();
    const runner = new EditorialShadowRunner(gateway, ledger, () => ({
      mode: "observe",
      provider: "local",
      model: "shadow-model",
      timeoutMs: 1_000,
      maxArticles: 1,
      circuitFailureThreshold: 3,
      circuitCooldownMs: 60_000,
    }));

    await runner.observe({ pipelineRunId: "pipeline-2", articles: [article(2), article(3)] });

    expect(gateway.executeTask).toHaveBeenCalledTimes(1);
    expect(ledger.startRun).toHaveBeenCalledWith(expect.objectContaining({
      articleId: "000000000000000000000002",
      pipelineRunId: "pipeline-2",
      correlationId: "pipeline-2",
      model: "shadow-model",
    }));
  });

  it("opens a provider circuit after configured execution failures and leaves publishing fail-open", async () => {
    const gateway = gatewayStub();
    gateway.executeTask.mockRejectedValue(new Error("provider unavailable"));
    const ledger = ledgerStub();
    const runner = new EditorialShadowRunner(gateway, ledger, () => ({
      mode: "observe",
      provider: "local",
      timeoutMs: 1_000,
      maxArticles: 1,
      circuitFailureThreshold: 1,
      circuitCooldownMs: 60_000,
    }));

    await runner.observe({ pipelineRunId: "pipeline-failure-1", articles: [article(4)] });
    await runner.observe({ pipelineRunId: "pipeline-failure-2", articles: [article(5)] });

    expect(gateway.executeTask).toHaveBeenCalledTimes(1);
    expect(ledger.startRun).toHaveBeenCalledTimes(1);
    expect(ledger.failRun).toHaveBeenCalledWith(expect.objectContaining({
      status: "failed",
      errorCode: "llm_execution_failed",
    }));
  });
});
