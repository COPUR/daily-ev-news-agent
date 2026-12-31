export type SharedInferenceBackend = "vllm" | "kserve" | "llm-d";

export type DemandDriver =
  | "multi-model"
  | "gpu-concurrency"
  | "latency-sla"
  | "data-residency"
  | "controlled-rollout";

export type SharedInferenceDemandThresholds = {
  minWindowDays: number;
  minDistinctModels: number;
  minPeakConcurrency: number;
  minGpuUtilizationPct: number;
  maxConcurrentInFlightCeiling: number;
  minTimeoutMs: number;
  maxTimeoutMs: number;
};

export type SharedInferenceDemandMeasurement = {
  measurementId: string;
  windowDays: number;
  measuredAt: string;
  distinctActiveModels: number;
  peakConcurrentRequests: number;
  p95LatencyMs: number;
  latencySloMs: number;
  gpuUtilizationPct: number;
  monthlyHostedCostUsd: number;
  estimatedSelfHostedCostUsd: number;
  dataResidencyRequired: boolean;
  controlledRolloutRequired: boolean;
  evidenceArtifactRef: string;
};

export type SharedInferencePlaneConfig = {
  enabled: boolean;
  backend: SharedInferenceBackend;
  internalEndpointUrl: string;
  allowedModels: string[];
  maxConcurrentInFlight: number;
  timeoutMs: number;
};

export type SharedInferenceAdmissionDecision = "admitted" | "deferred";

export type SharedInferenceAdmissionVerdict = {
  decision: SharedInferenceAdmissionDecision;
  idempotencyKey: string;
  configHash: string;
  satisfiedDrivers: DemandDriver[];
  reasons: string[];
  evaluatedAt: string;
};

export type SharedInferencePlaneStatus = "deferred" | "active";

export type SharedInferencePlaneState = {
  status: SharedInferencePlaneStatus;
  activeConfig: SharedInferencePlaneConfig | null;
  lastVerdict: SharedInferenceAdmissionVerdict | null;
  admittedMeasurementIds: string[];
  verdictsByIdempotencyKey: Record<string, SharedInferenceAdmissionVerdict>;
};

export type SharedInferenceAuditEntry = {
  eventId: string;
  timestamp: string;
  action: "activate" | "defer" | "deactivate";
  idempotencyKey: string;
  decision: SharedInferenceAdmissionDecision | "deactivated";
  backend: SharedInferenceBackend | null;
  reasons: string[];
};

export type SharedInferencePlaneErrorCode =
  | "invalid_shared_inference_config"
  | "invalid_internal_endpoint"
  | "invalid_demand_measurement"
  | "shared_inference_demand_not_met"
  | "shared_inference_disabled"
  | "shared_inference_not_active"
  | "model_not_allowed"
  | "concurrency_ceiling_exhausted";

export class SharedInferencePlaneError extends Error {
  readonly code: SharedInferencePlaneErrorCode;

  constructor(code: SharedInferencePlaneErrorCode, message: string) {
    super(message);
    this.name = "SharedInferencePlaneError";
    this.code = code;
  }
}
