import { describe, expect, it, vi } from "vitest";
import {
  LlmGatewayService,
  type LlmProviderStrategyPort,
} from "../src/services/llmGateway/index.js";
import {
  DEFAULT_DEMAND_THRESHOLDS,
  SharedInferencePlaneError,
  SharedInferencePlaneService,
  createInMemorySharedInferenceStateStore,
  evaluateSharedInferenceAdmission,
  validateDemandMeasurement,
  validateInternalInferenceEndpoint,
  validateSharedInferenceConfig,
  type SharedInferenceDemandMeasurement,
  type SharedInferencePlaneConfig,
} from "../src/services/sharedInferencePlane/index.js";

function createLocalStrategy(overrideRunChat?: LlmProviderStrategyPort["runChat"]) {
  return {
    provider: "local" as const,
    runPrompt: vi.fn(async (args) => ({
      provider: "local" as const,
      endpointUrl: args.endpointUrl || null,
      model: args.model || "qwen3-14b-instruct",
      durationMs: 5,
      request: args,
      response: { ok: true },
      content: "prompt-ok",
      reasoning: null,
    })),
    runChat: vi.fn(overrideRunChat || (async (args) => ({
      provider: "local" as const,
      endpointUrl: args.endpointUrl || null,
      model: args.model || "qwen3-14b-instruct",
      durationMs: 5,
      request: args,
      response: { ok: true },
      content: "chat-ok",
      reasoning: null,
    }))),
  };
}

function validConfig(overrides: Partial<SharedInferencePlaneConfig> = {}): SharedInferencePlaneConfig {
  return {
    enabled: true,
    backend: "vllm",
    internalEndpointUrl: "http://vllm-router.inference.svc.cluster.local:8000/v1",
    allowedModels: ["qwen3-14b-instruct", "llama3-8b-instruct"],
    maxConcurrentInFlight: 8,
    timeoutMs: 15_000,
    ...overrides,
  };
}

function validMeasurement(
  overrides: Partial<SharedInferenceDemandMeasurement> = {},
): SharedInferenceDemandMeasurement {
  return {
    measurementId: "meas-2026-12-31",
    windowDays: 14,
    measuredAt: "2026-12-31T08:00:00.000Z",
    distinctActiveModels: 2,
    peakConcurrentRequests: 10,
    p95LatencyMs: 2800,
    latencySloMs: 2000,
    gpuUtilizationPct: 75,
    monthlyHostedCostUsd: 1600,
    estimatedSelfHostedCostUsd: 900,
    dataResidencyRequired: false,
    controlledRolloutRequired: false,
    evidenceArtifactRef: "reports/capacity/2026-12-31.json",
    ...overrides,
  };
}

describe("DEN-31 [HARN-013] Shared Inference Plane", () => {
  describe("endpoint and config validation", () => {
    it("accepts internal cluster, RFC1918, loopback, and single-label service endpoints", () => {
      expect(validateInternalInferenceEndpoint("http://vllm.inference.svc.cluster.local:8000/v1"))
        .toBe("http://vllm.inference.svc.cluster.local:8000/v1");
      expect(validateInternalInferenceEndpoint("https://kserve-router.internal:8443/v1"))
        .toBe("https://kserve-router.internal:8443/v1");
      expect(validateInternalInferenceEndpoint("http://10.42.0.15:8000/v1"))
        .toBe("http://10.42.0.15:8000/v1");
      expect(validateInternalInferenceEndpoint("http://172.20.1.5:8000/v1"))
        .toBe("http://172.20.1.5:8000/v1");
      expect(validateInternalInferenceEndpoint("http://192.168.10.5:8000/v1"))
        .toBe("http://192.168.10.5:8000/v1");
      expect(validateInternalInferenceEndpoint("http://127.0.0.1:8000/v1"))
        .toBe("http://127.0.0.1:8000/v1");
      expect(validateInternalInferenceEndpoint("http://llm-d-gateway:8000/v1"))
        .toBe("http://llm-d-gateway:8000/v1");
    });

    it("rejects public endpoints, metadata IPs, URL credentials, queries, and invalid schemes", () => {
      const invalidUrls = [
        "",
        "not-a-url",
        "ftp://vllm.svc.cluster.local:8000/v1",
        "http://user:pass@vllm.svc.cluster.local:8000/v1",
        "http://vllm.svc.cluster.local:8000/v1?token=abc",
        "http://vllm.svc.cluster.local:8000/v1#frag",
        "https://api.openai.com/v1",
        "https://public-vllm.example.com/v1",
        "http://169.254.169.254/latest/meta-data",
        "http://metadata.google.internal/computeMetadata/v1",
        "http://0.0.0.0:8000/v1",
        "http://8.8.8.8:8000/v1",
      ];
      for (const url of invalidUrls) {
        expect(() => validateInternalInferenceEndpoint(url)).toThrow(SharedInferencePlaneError);
      }
    });

    it("validates supported backends (vllm, kserve, llm-d) and rejects invalid configs", () => {
      expect(validateSharedInferenceConfig(validConfig({ backend: "vllm" })).backend).toBe("vllm");
      expect(validateSharedInferenceConfig(validConfig({ backend: "kserve" })).backend).toBe("kserve");
      expect(validateSharedInferenceConfig(validConfig({ backend: "llm-d" })).backend).toBe("llm-d");

      expect(() => validateSharedInferenceConfig(validConfig({ backend: "openai" as any })))
        .toThrow(/unsupported shared inference backend/i);
      expect(() => validateSharedInferenceConfig(validConfig({ allowedModels: [] })))
        .toThrow(/at least one allowed model/i);
      expect(() => validateSharedInferenceConfig(validConfig({ maxConcurrentInFlight: 0 })))
        .toThrow(/maxConcurrentInFlight/i);
      expect(() => validateSharedInferenceConfig(validConfig({ maxConcurrentInFlight: 999 })))
        .toThrow(/maxConcurrentInFlight/i);
      expect(() => validateSharedInferenceConfig(validConfig({ timeoutMs: 500 })))
        .toThrow(/timeoutMs/i);
    });
  });

  describe("demand measurement validation and admission evaluation", () => {
    it("rejects incomplete or out-of-range measurements", () => {
      expect(() => validateDemandMeasurement(validMeasurement({ measurementId: "" })))
        .toThrow(SharedInferencePlaneError);
      expect(() => validateDemandMeasurement(validMeasurement({ windowDays: 3 })))
        .toThrow(/at least 7 days/i);
      expect(() => validateDemandMeasurement(validMeasurement({ measuredAt: "not-a-date" })))
        .toThrow(/measuredAt/i);
      expect(() => validateDemandMeasurement(validMeasurement({ gpuUtilizationPct: 120 })))
        .toThrow(/gpuUtilizationPct/i);
      expect(() => validateDemandMeasurement(validMeasurement({ monthlyHostedCostUsd: -1 })))
        .toThrow(/cost/i);
      expect(() => validateDemandMeasurement(validMeasurement({ evidenceArtifactRef: "   " })))
        .toThrow(/evidenceArtifactRef/i);
    });

    it("defers admission when no GPU, multi-model, latency, residency, or rollout driver is met", () => {
      const verdict = evaluateSharedInferenceAdmission(
        validConfig(),
        validMeasurement({
          distinctActiveModels: 1,
          peakConcurrentRequests: 2,
          p95LatencyMs: 800,
          latencySloMs: 2000,
          gpuUtilizationPct: 15,
          dataResidencyRequired: false,
          controlledRolloutRequired: false,
        }),
        DEFAULT_DEMAND_THRESHOLDS,
        "2026-12-31T09:00:00.000Z",
      );
      expect(verdict.decision).toBe("deferred");
      expect(verdict.satisfiedDrivers).toEqual([]);
      expect(verdict.reasons.length).toBeGreaterThan(0);
    });

    it("admits when measured multi-model or GPU concurrency demand meets thresholds", () => {
      const verdict = evaluateSharedInferenceAdmission(
        validConfig(),
        validMeasurement(),
        DEFAULT_DEMAND_THRESHOLDS,
        "2026-12-31T09:00:00.000Z",
      );
      expect(verdict.decision).toBe("admitted");
      expect(verdict.satisfiedDrivers).toEqual(
        expect.arrayContaining(["multi-model", "gpu-concurrency", "latency-sla"]),
      );
    });
  });

  describe("SharedInferencePlaneService lifecycle, gateway routing, and idempotency", () => {
    it("activates on admitted demand, routes tool-free tasks through LlmGatewayPort, and enforces model allowlist", async () => {
      const store = createInMemorySharedInferenceStateStore();
      const strategy = createLocalStrategy();
      const gateway = new LlmGatewayService([strategy]);
      const service = new SharedInferencePlaneService({ store, gateway });

      const verdict = await service.activatePlane({
        config: validConfig(),
        measurement: validMeasurement(),
        evaluatedAt: "2026-12-31T09:00:00.000Z",
      });
      expect(verdict.decision).toBe("admitted");

      const response = await service.executeTask({
        provider: "local",
        model: "qwen3-14b-instruct",
        task: { id: "editorial.recommendation.v1", toolMode: "none" },
        messages: [{ role: "user", content: "Evaluate EV news." }],
      });
      expect(response.content).toBe("chat-ok");
      expect(strategy.runChat).toHaveBeenCalledWith(expect.objectContaining({
        endpointUrl: "http://vllm-router.inference.svc.cluster.local:8000/v1",
        model: "qwen3-14b-instruct",
      }));

      await expect(service.executeTask({
        provider: "local",
        model: "unapproved-model",
        task: { id: "editorial.recommendation.v1", toolMode: "none" },
        messages: [{ role: "user", content: "Evaluate EV news." }],
      })).rejects.toThrow(/not in the shared inference plane allowlist/i);
    });

    it("fails closed when plane is deferred, disabled, or concurrency ceiling is exhausted", async () => {
      const store = createInMemorySharedInferenceStateStore();
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      const strategy = createLocalStrategy(async (args) => {
        await pending;
        return {
          provider: "local",
          endpointUrl: args.endpointUrl || null,
          model: args.model || "qwen3-14b-instruct",
          durationMs: 5,
          request: args,
          response: { ok: true },
          content: "delayed-ok",
          reasoning: null,
        };
      });
      const gateway = new LlmGatewayService([strategy]);
      const service = new SharedInferencePlaneService({ store, gateway });

      await expect(service.executeTask({
        provider: "local",
        model: "qwen3-14b-instruct",
        task: { id: "editorial.recommendation.v1", toolMode: "none" },
        messages: [{ role: "user", content: "Evaluate EV news." }],
      })).rejects.toThrow(/not active/i);

      await expect(service.activatePlane({
        config: validConfig({ enabled: false }),
        measurement: validMeasurement(),
      })).rejects.toThrow(/disabled/i);

      await service.activatePlane({
        config: validConfig({ maxConcurrentInFlight: 1 }),
        measurement: validMeasurement(),
      });

      const first = service.executeTask({
        provider: "local",
        model: "qwen3-14b-instruct",
        task: { id: "editorial.recommendation.v1", toolMode: "none" },
        messages: [{ role: "user", content: "First" }],
      });
      await expect(service.executeTask({
        provider: "local",
        model: "qwen3-14b-instruct",
        task: { id: "editorial.recommendation.v1", toolMode: "none" },
        messages: [{ role: "user", content: "Second" }],
      })).rejects.toThrow(/concurrency ceiling/i);

      release();
      expect((await first).content).toBe("delayed-ok");
    });

    it("is idempotent on repeated activation and deactivation", async () => {
      const store = createInMemorySharedInferenceStateStore();
      const gateway = new LlmGatewayService([createLocalStrategy()]);
      const service = new SharedInferencePlaneService({ store, gateway });

      const config = validConfig();
      const measurement = validMeasurement();
      const v1 = await service.activatePlane({ config, measurement, evaluatedAt: "2026-12-31T09:00:00.000Z" });
      const v2 = await service.activatePlane({ config, measurement, evaluatedAt: "2026-12-31T09:01:00.000Z" });

      expect(v2).toEqual(v1);
      expect((await service.getState()).admittedMeasurementIds).toEqual(["meas-2026-12-31"]);
      expect((await store.listAudit()).length).toBe(1);

      const d1 = await service.deactivatePlane("cost review");
      const d2 = await service.deactivatePlane("cost review");
      expect(d1.status).toBe("deferred");
      expect(d2.status).toBe("deferred");
      expect((await store.listAudit()).length).toBe(2);
    });

    it("records deferred verdicts idempotently without activating the plane and supports residency/rollout drivers", async () => {
      const store = createInMemorySharedInferenceStateStore();
      const gateway = new LlmGatewayService([createLocalStrategy()]);
      const service = new SharedInferencePlaneService({ store, gateway });

      const lowDemand = validMeasurement({
        measurementId: "meas-low-1",
        distinctActiveModels: 1,
        peakConcurrentRequests: 2,
        p95LatencyMs: 500,
        latencySloMs: 2000,
        gpuUtilizationPct: 10,
      });

      await expect(service.activatePlane({ config: validConfig(), measurement: lowDemand }))
        .rejects.toThrow(/remains deferred/i);
      await expect(service.activatePlane({ config: validConfig(), measurement: lowDemand }))
        .rejects.toThrow(/remains deferred/i);
      expect((await store.listAudit()).length).toBe(1);
      expect((await service.getState()).status).toBe("deferred");

      const residencyVerdict = await service.activatePlane({
        config: validConfig({ backend: "llm-d" }),
        measurement: validMeasurement({
          measurementId: "meas-residency-1",
          distinctActiveModels: 1,
          peakConcurrentRequests: 2,
          p95LatencyMs: 500,
          latencySloMs: 2000,
          gpuUtilizationPct: 10,
          dataResidencyRequired: true,
          controlledRolloutRequired: true,
        }),
      });
      expect(residencyVerdict.decision).toBe("admitted");
      expect(residencyVerdict.satisfiedDrivers).toEqual(["data-residency", "controlled-rollout"]);
    });
  });
});
