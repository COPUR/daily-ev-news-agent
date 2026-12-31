import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  LlmGatewayService,
  type LlmProviderStrategyPort,
} from "../../../src/services/llmGateway/index.js";
import {
  SharedInferencePlaneError,
  SharedInferencePlaneService,
  createInMemorySharedInferenceStateStore,
  type SharedInferenceAdmissionVerdict,
  type SharedInferenceDemandMeasurement,
  type SharedInferencePlaneConfig,
} from "../../../src/services/sharedInferencePlane/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den31WorldState = {
  store: ReturnType<typeof createInMemorySharedInferenceStateStore>;
  gateway: LlmGatewayService;
  dispatchedCalls: Array<{ endpointUrl?: string; model?: string }>;
  service: SharedInferencePlaneService;
  lastConfig: SharedInferencePlaneConfig | null;
  lastMeasurement: SharedInferenceDemandMeasurement | null;
  firstVerdict: SharedInferenceAdmissionVerdict | null;
  secondVerdict: SharedInferenceAdmissionVerdict | null;
  lastError: unknown;
  auditCountBeforeNegative: number;
};

const states = new WeakMap<DenAcceptanceWorld, Den31WorldState>();

function createStubLocalStrategy(
  dispatchedCalls: Array<{ endpointUrl?: string; model?: string }>,
): LlmProviderStrategyPort {
  return {
    provider: "local",
    async runPrompt(args) {
      dispatchedCalls.push({ endpointUrl: args.endpointUrl, model: args.model });
      return {
        provider: "local",
        endpointUrl: args.endpointUrl || null,
        model: args.model || "qwen3.8:latest",
        durationMs: 12,
        request: args,
        response: { ok: true },
        content: "ok",
        reasoning: null,
      };
    },
    async runChat(args) {
      dispatchedCalls.push({ endpointUrl: args.endpointUrl, model: args.model });
      return {
        provider: "local",
        endpointUrl: args.endpointUrl || null,
        model: args.model || "qwen3.8:latest",
        durationMs: 12,
        request: args,
        response: { ok: true },
        content: "{\"recommendation\":\"ok\"}",
        reasoning: null,
      };
    },
  };
}

function getState(world: DenAcceptanceWorld): Den31WorldState {
  const existing = states.get(world);
  if (existing) return existing;
  const store = createInMemorySharedInferenceStateStore();
  const dispatchedCalls: Array<{ endpointUrl?: string; model?: string }> = [];
  const gateway = new LlmGatewayService([createStubLocalStrategy(dispatchedCalls)]);
  const service = new SharedInferencePlaneService({ store, gateway });
  const created: Den31WorldState = {
    store,
    gateway,
    dispatchedCalls,
    service,
    lastConfig: null,
    lastMeasurement: null,
    firstVerdict: null,
    secondVerdict: null,
    lastError: null,
    auditCountBeforeNegative: 0,
  };
  states.set(world, created);
  return created;
}

Given("a deferred DEN-31 shared inference plane backed by the model-neutral LLM gateway", function () {
  states.delete(this as DenAcceptanceWorld);
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.service);
});

When("an operator submits verified 14-day GPU and multi-model demand measurements for an internal vllm endpoint", async function () {
  const state = getState(this as DenAcceptanceWorld);
  state.lastConfig = {
    enabled: true,
    backend: "vllm",
    internalEndpointUrl: "http://vllm-router.inference.svc.cluster.local:8000/v1",
    allowedModels: ["qwen3-14b-instruct", "llama3-8b-instruct"],
    maxConcurrentInFlight: 16,
    timeoutMs: 15_000,
  };
  state.lastMeasurement = {
    measurementId: "meas-den31-2026-12",
    windowDays: 14,
    measuredAt: "2026-12-31T10:00:00.000Z",
    distinctActiveModels: 2,
    peakConcurrentRequests: 12,
    p95LatencyMs: 3200,
    latencySloMs: 2500,
    gpuUtilizationPct: 78,
    monthlyHostedCostUsd: 1800,
    estimatedSelfHostedCostUsd: 950,
    dataResidencyRequired: true,
    controlledRolloutRequired: false,
    evidenceArtifactRef: "reports/capacity/den31-2026-12.json",
  };
  state.firstVerdict = await state.service.activatePlane({
    config: state.lastConfig,
    measurement: state.lastMeasurement,
    evaluatedAt: "2026-12-31T10:05:00.000Z",
  });
});

Then("the shared inference plane is admitted and activated for the approved internal models", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.firstVerdict?.decision, "admitted");
  assert.ok(state.firstVerdict?.satisfiedDrivers.includes("multi-model"));
  assert.ok(state.firstVerdict?.satisfiedDrivers.includes("gpu-concurrency"));
  const current = await state.service.getState();
  assert.equal(current.status, "active");
  assert.equal(current.activeConfig?.backend, "vllm");
  assert.deepEqual(current.activeConfig?.allowedModels, ["qwen3-14b-instruct", "llama3-8b-instruct"]);
});

Then("executing a tool-free editorial task routes through the LLM gateway to the internal shared inference endpoint", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const response = await state.service.executeTask({
    provider: "local",
    model: "qwen3-14b-instruct",
    task: { id: "editorial.recommendation.v1", toolMode: "none" },
    messages: [{ role: "user", content: "Summarize EV charging grid news." }],
  });
  assert.equal(response.endpointUrl, "http://vllm-router.inference.svc.cluster.local:8000/v1");
  assert.equal(state.dispatchedCalls.length, 1);
  assert.equal(state.dispatchedCalls[0]?.endpointUrl, "http://vllm-router.inference.svc.cluster.local:8000/v1");
});

When("an operator attempts activation with low demand below GPU and multi-model thresholds", async function () {
  const state = getState(this as DenAcceptanceWorld);
  state.lastError = null;
  state.auditCountBeforeNegative = (await state.store.listAudit()).length;
  try {
    await state.service.activatePlane({
      config: {
        enabled: true,
        backend: "kserve",
        internalEndpointUrl: "http://kserve-gateway.inference.svc.cluster.local:8080/v1",
        allowedModels: ["qwen3-14b-instruct"],
        maxConcurrentInFlight: 8,
        timeoutMs: 15_000,
      },
      measurement: {
        measurementId: "meas-den31-low-demand",
        windowDays: 14,
        measuredAt: "2026-12-31T10:00:00.000Z",
        distinctActiveModels: 1,
        peakConcurrentRequests: 2,
        p95LatencyMs: 900,
        latencySloMs: 2500,
        gpuUtilizationPct: 18,
        monthlyHostedCostUsd: 120,
        estimatedSelfHostedCostUsd: 900,
        dataResidencyRequired: false,
        controlledRolloutRequired: false,
        evidenceArtifactRef: "reports/capacity/den31-low.json",
      },
    });
  } catch (error) {
    state.lastError = error;
  }
});

Then("activation is rejected with an explicit demand-not-met error and the plane remains deferred", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.lastError instanceof SharedInferencePlaneError);
  assert.equal((state.lastError as SharedInferencePlaneError).code, "shared_inference_demand_not_met");
  const current = await state.service.getState();
  assert.equal(current.status, "deferred");
  assert.equal(current.activeConfig, null);
});

When("an operator attempts activation with a public internet inference endpoint", async function () {
  const state = getState(this as DenAcceptanceWorld);
  state.lastError = null;
  state.auditCountBeforeNegative = (await state.store.listAudit()).length;
  try {
    await state.service.activatePlane({
      config: {
        enabled: true,
        backend: "llm-d",
        internalEndpointUrl: "https://public-vllm.example.com/v1",
        allowedModels: ["qwen3-14b-instruct"],
        maxConcurrentInFlight: 8,
        timeoutMs: 15_000,
      },
      measurement: {
        measurementId: "meas-den31-public-url",
        windowDays: 14,
        measuredAt: "2026-12-31T10:00:00.000Z",
        distinctActiveModels: 3,
        peakConcurrentRequests: 16,
        p95LatencyMs: 3100,
        latencySloMs: 2000,
        gpuUtilizationPct: 85,
        monthlyHostedCostUsd: 2400,
        estimatedSelfHostedCostUsd: 1000,
        dataResidencyRequired: true,
        controlledRolloutRequired: true,
        evidenceArtifactRef: "reports/capacity/den31-public.json",
      },
    });
  } catch (error) {
    state.lastError = error;
  }
});

Then("activation is rejected with an explicit endpoint-policy error and zero partial state is written", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.lastError instanceof SharedInferencePlaneError);
  assert.equal((state.lastError as SharedInferencePlaneError).code, "invalid_internal_endpoint");
  const current = await state.service.getState();
  assert.equal(current.status, "deferred");
  assert.equal(current.activeConfig, null);
  assert.equal((await state.store.listAudit()).length, state.auditCountBeforeNegative);
});

When("the same DEN-31 activation request runs a second time", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.lastConfig);
  assert.ok(state.lastMeasurement);
  state.secondVerdict = await state.service.activatePlane({
    config: state.lastConfig,
    measurement: state.lastMeasurement,
    evaluatedAt: "2026-12-31T10:06:00.000Z",
  });
});

Then("the returned verdict is unchanged and no duplicate state or audit record is created", async function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.deepEqual(state.secondVerdict, state.firstVerdict);
  const current = await state.service.getState();
  assert.equal(current.admittedMeasurementIds.length, 1);
  const audits = await state.store.listAudit();
  assert.equal(audits.length, 1);
});
