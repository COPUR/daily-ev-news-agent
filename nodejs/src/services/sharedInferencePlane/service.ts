import crypto from "node:crypto";
import type { LlmGatewayPort } from "../llmGateway/ports.js";
import type { LlmGatewayTaskRequest, LlmGatewayTaskResponse } from "../llmGateway/types.js";
import {
  DEFAULT_DEMAND_THRESHOLDS,
  evaluateSharedInferenceAdmission,
  validateDemandMeasurement,
  validateSharedInferenceConfig,
} from "./domain.js";
import type { SharedInferenceStateStorePort } from "./ports.js";
import {
  SharedInferencePlaneError,
  type SharedInferenceAdmissionVerdict,
  type SharedInferenceDemandMeasurement,
  type SharedInferenceDemandThresholds,
  type SharedInferencePlaneConfig,
  type SharedInferencePlaneState,
} from "./types.js";

export type SharedInferencePlaneServiceDependencies = {
  store: SharedInferenceStateStorePort;
  gateway: LlmGatewayPort;
  thresholds?: SharedInferenceDemandThresholds;
};

export class SharedInferencePlaneService {
  private readonly store: SharedInferenceStateStorePort;
  private readonly gateway: LlmGatewayPort;
  private readonly thresholds: SharedInferenceDemandThresholds;
  private activeInFlight = 0;

  constructor(deps: SharedInferencePlaneServiceDependencies) {
    this.store = deps.store;
    this.gateway = deps.gateway;
    this.thresholds = deps.thresholds || DEFAULT_DEMAND_THRESHOLDS;
  }

  async getState(): Promise<SharedInferencePlaneState> {
    return this.store.getState();
  }

  async activatePlane(args: {
    config: SharedInferencePlaneConfig;
    measurement: SharedInferenceDemandMeasurement;
    evaluatedAt?: string;
  }): Promise<SharedInferenceAdmissionVerdict> {
    const config = validateSharedInferenceConfig(args.config, this.thresholds);
    const measurement = validateDemandMeasurement(args.measurement, this.thresholds);
    if (!config.enabled) {
      throw new SharedInferencePlaneError(
        "shared_inference_disabled",
        "Shared inference plane is disabled by configuration",
      );
    }

    const evaluatedAt = args.evaluatedAt || new Date().toISOString();
    const verdict = evaluateSharedInferenceAdmission(config, measurement, this.thresholds, evaluatedAt);
    const current = await this.store.getState();

    const existingVerdict = current.verdictsByIdempotencyKey[verdict.idempotencyKey];
    if (existingVerdict) {
      if (existingVerdict.decision === "admitted") {
        return existingVerdict;
      }
      throw new SharedInferencePlaneError(
        "shared_inference_demand_not_met",
        existingVerdict.reasons.join("; "),
      );
    }

    if (verdict.decision !== "admitted") {
      await this.store.saveState({
        ...current,
        status: current.status,
        lastVerdict: verdict,
        verdictsByIdempotencyKey: {
          ...current.verdictsByIdempotencyKey,
          [verdict.idempotencyKey]: verdict,
        },
      });
      await this.store.appendAudit({
        eventId: crypto.randomUUID(),
        timestamp: evaluatedAt,
        action: "defer",
        idempotencyKey: verdict.idempotencyKey,
        decision: "deferred",
        backend: config.backend,
        reasons: verdict.reasons,
      });
      throw new SharedInferencePlaneError(
        "shared_inference_demand_not_met",
        verdict.reasons.join("; "),
      );
    }

    const admittedMeasurementIds = current.admittedMeasurementIds.includes(measurement.measurementId)
      ? current.admittedMeasurementIds
      : [...current.admittedMeasurementIds, measurement.measurementId];

    await this.store.saveState({
      status: "active",
      activeConfig: config,
      lastVerdict: verdict,
      admittedMeasurementIds,
      verdictsByIdempotencyKey: {
        ...current.verdictsByIdempotencyKey,
        [verdict.idempotencyKey]: verdict,
      },
    });
    await this.store.appendAudit({
      eventId: crypto.randomUUID(),
      timestamp: evaluatedAt,
      action: "activate",
      idempotencyKey: verdict.idempotencyKey,
      decision: "admitted",
      backend: config.backend,
      reasons: verdict.reasons,
    });
    return verdict;
  }

  async deactivatePlane(reason: string, timestamp = new Date().toISOString()): Promise<SharedInferencePlaneState> {
    const current = await this.store.getState();
    if (current.status === "deferred" && current.activeConfig === null) {
      return current;
    }
    const nextState: SharedInferencePlaneState = {
      ...current,
      status: "deferred",
      activeConfig: null,
    };
    await this.store.saveState(nextState);
    await this.store.appendAudit({
      eventId: crypto.randomUUID(),
      timestamp,
      action: "deactivate",
      idempotencyKey: current.lastVerdict?.idempotencyKey || "manual-deactivate",
      decision: "deactivated",
      backend: current.activeConfig?.backend || null,
      reasons: [String(reason || "operator deactivation").trim()],
    });
    return nextState;
  }

  async executeTask(request: LlmGatewayTaskRequest): Promise<LlmGatewayTaskResponse> {
    const current = await this.store.getState();
    if (current.status !== "active" || !current.activeConfig) {
      throw new SharedInferencePlaneError(
        "shared_inference_not_active",
        "Shared inference plane is not active; measured GPU or multi-model demand admission is required first",
      );
    }

    const activeConfig = current.activeConfig;
    const requestedModel = String(request.model ?? "").trim() || activeConfig.allowedModels[0];
    if (!activeConfig.allowedModels.includes(requestedModel)) {
      throw new SharedInferencePlaneError(
        "model_not_allowed",
        `Model '${requestedModel}' is not in the shared inference plane allowlist`,
      );
    }

    if (this.activeInFlight >= activeConfig.maxConcurrentInFlight) {
      throw new SharedInferencePlaneError(
        "concurrency_ceiling_exhausted",
        `Shared inference plane concurrency ceiling (${activeConfig.maxConcurrentInFlight}) is exhausted`,
      );
    }

    this.activeInFlight += 1;
    try {
      return await this.gateway.executeTask({
        ...request,
        provider: "local",
        endpointUrl: activeConfig.internalEndpointUrl,
        model: requestedModel,
        timeoutMs: Math.min(request.timeoutMs ?? activeConfig.timeoutMs, activeConfig.timeoutMs),
      });
    } finally {
      this.activeInFlight -= 1;
    }
  }
}
