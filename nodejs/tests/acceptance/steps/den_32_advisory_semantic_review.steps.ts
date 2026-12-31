import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import type { LlmGatewayTaskRequest, LlmGatewayTaskResponse } from "../../../src/services/llmGateway/index.js";
import {
  ADVISORY_SEMANTIC_REVIEW_TASK_ID,
  AdvisorySemanticReviewError,
  AdvisorySemanticReviewService,
  type AdvisorySemanticReviewInput,
  type AdvisorySemanticReviewReport,
  type AdvisorySemanticReviewStorePort,
} from "../../../src/services/semanticReview/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den32State = {
  input: AdvisorySemanticReviewInput | null;
  report: AdvisorySemanticReviewReport | null;
  secondReport: AdvisorySemanticReviewReport | null;
  outageReport: AdvisorySemanticReviewReport | null;
  invalidError: unknown;
  gatewayCalls: number;
  savedReports: AdvisorySemanticReviewReport[];
  store: AdvisorySemanticReviewStorePort;
};

const states = new WeakMap<DenAcceptanceWorld, Den32State>();

function createState(): Den32State {
  const savedReports: AdvisorySemanticReviewReport[] = [];
  const store: AdvisorySemanticReviewStorePort = {
    async findByInputHash(inputSha256: string) {
      return savedReports.find((item) => item.inputSha256 === inputSha256) ?? null;
    },
    async saveReport(report: AdvisorySemanticReviewReport) {
      savedReports.push(report);
    },
  };
  return {
    input: null,
    report: null,
    secondReport: null,
    outageReport: null,
    invalidError: null,
    gatewayCalls: 0,
    savedReports,
    store,
  };
}

function getState(world: DenAcceptanceWorld): Den32State {
  const existing = states.get(world);
  if (existing) return existing;
  const created = createState();
  states.set(world, created);
  return created;
}

function buildValidReviewPayload(): string {
  return JSON.stringify({
    summary: "Detected one duplicated parser and one overly abstract factory wrapper.",
    findings: [
      {
        category: "semantic_duplication",
        severity: "medium",
        filePath: "nodejs/src/services/sample/parser.ts",
        symbolOrArea: "parseRecordPayload",
        summary: "Duplicates canonical payload normalization already present in the domain module.",
        rationale: "Both modules normalize whitespace and strip wrappers identically.",
        suggestedSimplification: "Reuse the existing domain normalization function.",
        confidence: 0.86,
      },
      {
        category: "overengineering",
        severity: "low",
        filePath: "nodejs/src/services/sample/factory.ts",
        symbolOrArea: "AbstractStrategyFactoryBuilder",
        summary: "Multi-layer factory wrapper serves only a single concrete implementation.",
        rationale: "Indirection adds boilerplate without multiple variants or extension needs.",
        suggestedSimplification: "Replace with a direct constructor function.",
        confidence: 0.81,
      },
    ],
  });
}

function buildMockGateway(state: Den32State, options?: { fail?: boolean }) {
  return {
    async executeTask(request: LlmGatewayTaskRequest): Promise<LlmGatewayTaskResponse> {
      state.gatewayCalls += 1;
      assert.equal(request.task.id, ADVISORY_SEMANTIC_REVIEW_TASK_ID);
      assert.equal(request.task.toolMode, "none");
      if (options?.fail) {
        throw new Error("upstream_provider_timeout");
      }
      return {
        provider: "local",
        endpointUrl: "http://llm.internal",
        model: "review-test-model",
        durationMs: 14,
        request: {},
        response: {},
        content: buildValidReviewPayload(),
        reasoning: null,
        task: {
          id: ADVISORY_SEMANTIC_REVIEW_TASK_ID,
          toolMode: "none",
          allowedToolNames: [],
        },
      };
    },
  };
}

Given("deterministic checks have passed for a bounded code scope", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.input = {
    reviewId: "rev-den32-happy",
    deterministicChecks: {
      passed: true,
      checks: [
        { name: "build", passed: true },
        { name: "arch:guardrails", passed: true },
        { name: "test:harness", passed: true },
      ],
    },
    files: [
      {
        filePath: "nodejs/src/services/sample/parser.ts",
        diffOrContent: "export function parseRecordPayload(raw: string) { return raw.trim(); }",
      },
      {
        filePath: "nodejs/src/services/sample/factory.ts",
        diffOrContent: "export class AbstractStrategyFactoryBuilder { build() { return {}; } }",
      },
    ],
  };
});

When("the advisory semantic review runs through the tool-free LLM gateway", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.input);
  const service = new AdvisorySemanticReviewService(
    buildMockGateway(state),
    { provider: "local", mode: "advisory" },
    state.store,
  );
  state.report = await service.reviewNonBlocking(state.input);
});

Then("the review completes with advisory non-blocking status and identifies semantic duplication and overengineering findings", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.report);
  assert.equal(state.report.status, "completed");
  assert.equal(state.report.advisory, true);
  assert.equal(state.report.blocking, false);
  const categories = state.report.findings.map((finding) => finding.category);
  assert.ok(categories.includes("semantic_duplication"));
  assert.ok(categories.includes("overengineering"));
});

Then("every reported finding references only files within the approved review scope", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.input);
  assert.ok(state.report);
  const allowed = new Set(state.input.files.map((item) => item.filePath));
  for (const finding of state.report.findings) {
    assert.ok(allowed.has(finding.filePath), `unexpected filePath ${finding.filePath}`);
  }
});

Given("deterministic checks have failed for a code scope", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.input = {
    reviewId: "rev-den32-det-fail",
    deterministicChecks: {
      passed: false,
      checks: [
        { name: "build", passed: false },
      ],
    },
    files: [
      {
        filePath: "nodejs/src/services/sample/parser.ts",
        diffOrContent: "export const x = 1;",
      },
    ],
  };
});

When("the advisory semantic review is requested", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.input);
  const service = new AdvisorySemanticReviewService(
    buildMockGateway(state),
    { provider: "local", mode: "advisory" },
    state.store,
  );
  state.report = await service.reviewNonBlocking(state.input);
});

Then("the review is skipped without calling the model and remains non-blocking", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.report);
  assert.equal(state.report.status, "skipped_deterministic_failed");
  assert.equal(state.report.blocking, false);
  assert.equal(state.report.advisory, true);
  assert.equal(state.gatewayCalls, 0);
});

When("an invalid scope with path traversal or secret-like content is submitted", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const service = new AdvisorySemanticReviewService(
    buildMockGateway(state),
    { provider: "local", mode: "advisory" },
    state.store,
  );
  try {
    await service.reviewNonBlocking({
      reviewId: "rev-den32-invalid",
      deterministicChecks: { passed: true, checks: [{ name: "build", passed: true }] },
      files: [
        {
          filePath: "../.env",
          diffOrContent: "OPENAI_API_KEY=sk-proj-123456789012345678901234567890",
        },
      ],
    });
  } catch (error) {
    state.invalidError = error;
  }
});

Then("the review rejects the input with an explicit error and writes no partial state", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.invalidError instanceof AdvisorySemanticReviewError);
  assert.equal(state.savedReports.length, 0);
});

Given("an advisory semantic review has already completed for a bounded scope", async function () {
  const state = getState(this as DenAcceptanceWorld);
  state.input = {
    reviewId: "rev-den32-idempotent",
    deterministicChecks: {
      passed: true,
      checks: [{ name: "verify:fast", passed: true }],
    },
    files: [
      {
        filePath: "nodejs/src/services/sample/parser.ts",
        diffOrContent: "export function parseRecordPayload(raw: string) { return raw.trim(); }",
      },
      {
        filePath: "nodejs/src/services/sample/factory.ts",
        diffOrContent: "export class AbstractStrategyFactoryBuilder { build() { return {}; } }",
      },
    ],
  };
  const service = new AdvisorySemanticReviewService(
    buildMockGateway(state),
    { provider: "local", mode: "advisory" },
    state.store,
  );
  state.report = await service.reviewNonBlocking(state.input);
});

When("the same review runs again with identical inputs", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.input);
  const service = new AdvisorySemanticReviewService(
    buildMockGateway(state),
    { provider: "local", mode: "advisory" },
    state.store,
  );
  state.secondReport = await service.reviewNonBlocking(state.input);
});

Then("the cached advisory report is returned without duplicate model calls or duplicate records", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.report);
  assert.ok(state.secondReport);
  assert.equal(state.secondReport.inputSha256, state.report.inputSha256);
  assert.equal(state.secondReport.idempotentReplay, true);
  assert.equal(state.gatewayCalls, 1);
  assert.equal(state.savedReports.length, 1);
});

When("a new scope encounters a model provider outage in non-blocking mode", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const service = new AdvisorySemanticReviewService(
    buildMockGateway(state, { fail: true }),
    { provider: "local", mode: "advisory" },
    state.store,
  );
  state.outageReport = await service.reviewNonBlocking({
    reviewId: "rev-den32-outage",
    deterministicChecks: { passed: true, checks: [{ name: "verify:fast", passed: true }] },
    files: [
      {
        filePath: "nodejs/src/services/sample/other.ts",
        diffOrContent: "export const value = 42;",
      },
    ],
  });
});

Then("the review degrades to advisory unavailable without throwing or blocking", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.outageReport);
  assert.equal(state.outageReport.status, "advisory_unavailable");
  assert.equal(state.outageReport.advisory, true);
  assert.equal(state.outageReport.blocking, false);
  assert.deepEqual(state.outageReport.findings, []);
});
