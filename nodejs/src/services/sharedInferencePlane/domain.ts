import crypto from "node:crypto";
import net from "node:net";
import {
  SharedInferencePlaneError,
  type DemandDriver,
  type SharedInferenceAdmissionVerdict,
  type SharedInferenceBackend,
  type SharedInferenceDemandMeasurement,
  type SharedInferenceDemandThresholds,
  type SharedInferencePlaneConfig,
} from "./types.js";

const SUPPORTED_BACKENDS = new Set<SharedInferenceBackend>(["vllm", "kserve", "llm-d"]);

export const DEFAULT_DEMAND_THRESHOLDS: Readonly<SharedInferenceDemandThresholds> = Object.freeze({
  minWindowDays: 7,
  minDistinctModels: 2,
  minPeakConcurrency: 8,
  minGpuUtilizationPct: 70,
  maxConcurrentInFlightCeiling: 64,
  minTimeoutMs: 1_000,
  maxTimeoutMs: 120_000,
});

function isForbiddenMetadataOrLinkLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "0.0.0.0"
    || lower === "::"
    || lower === "metadata"
    || lower === "metadata.google"
    || lower === "metadata.google.internal"
    || lower === "169.254.169.254"
    || lower === "169.254.170.2"
    || lower === "100.100.100.200"
    || lower === "fd00:ec2::254"
  ) {
    return true;
  }
  return lower.startsWith("169.254.") || lower.startsWith("fe80:");
}

function isAllowedPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split(".").map((segment) => Number(segment));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isAllowedInternalHostname(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!clean || isForbiddenMetadataOrLinkLocalHost(clean)) return false;

  const ipVersion = net.isIP(clean);
  if (ipVersion === 4) {
    return isAllowedPrivateIpv4(clean);
  }
  if (ipVersion === 6) {
    return clean === "::1" || clean.startsWith("fc") || clean.startsWith("fd");
  }

  if (clean === "localhost") return true;
  if (clean.endsWith(".svc.cluster.local") || clean.endsWith(".svc") || clean.endsWith(".internal") || clean.endsWith(".local")) {
    return true;
  }
  // Single-label internal Kubernetes/Docker service name (e.g. "llm-d-gateway")
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(clean);
}

export function validateInternalInferenceEndpoint(rawUrl: string): string {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) {
    throw new SharedInferencePlaneError("invalid_internal_endpoint", "Internal inference endpoint URL is required");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SharedInferencePlaneError("invalid_internal_endpoint", "Internal inference endpoint URL is invalid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SharedInferencePlaneError(
      "invalid_internal_endpoint",
      "Internal inference endpoint must use HTTP or HTTPS",
    );
  }
  if (parsed.username || parsed.password) {
    throw new SharedInferencePlaneError(
      "invalid_internal_endpoint",
      "Internal inference endpoint URL credentials are not allowed",
    );
  }
  if (parsed.search || parsed.hash) {
    throw new SharedInferencePlaneError(
      "invalid_internal_endpoint",
      "Internal inference endpoint query parameters and fragments are not allowed",
    );
  }
  if (!isAllowedInternalHostname(parsed.hostname)) {
    throw new SharedInferencePlaneError(
      "invalid_internal_endpoint",
      `Shared inference endpoint must be an internal cluster or private network address: ${parsed.hostname}`,
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function validateSharedInferenceConfig(
  config: SharedInferencePlaneConfig,
  thresholds: SharedInferenceDemandThresholds = DEFAULT_DEMAND_THRESHOLDS,
): SharedInferencePlaneConfig {
  if (!config || typeof config !== "object") {
    throw new SharedInferencePlaneError("invalid_shared_inference_config", "Shared inference config is required");
  }
  if (!SUPPORTED_BACKENDS.has(config.backend)) {
    throw new SharedInferencePlaneError(
      "invalid_shared_inference_config",
      `Unsupported shared inference backend: ${String(config.backend)}`,
    );
  }

  const internalEndpointUrl = validateInternalInferenceEndpoint(config.internalEndpointUrl);
  const allowedModels = [
    ...new Set(
      (Array.isArray(config.allowedModels) ? config.allowedModels : [])
        .map((model) => String(model ?? "").trim())
        .filter(Boolean),
    ),
  ];
  if (allowedModels.length === 0) {
    throw new SharedInferencePlaneError(
      "invalid_shared_inference_config",
      "Shared inference config requires at least one allowed model",
    );
  }

  const maxConcurrentInFlight = Number(config.maxConcurrentInFlight);
  if (
    !Number.isInteger(maxConcurrentInFlight)
    || maxConcurrentInFlight < 1
    || maxConcurrentInFlight > thresholds.maxConcurrentInFlightCeiling
  ) {
    throw new SharedInferencePlaneError(
      "invalid_shared_inference_config",
      `maxConcurrentInFlight must be an integer between 1 and ${thresholds.maxConcurrentInFlightCeiling}`,
    );
  }

  const timeoutMs = Number(config.timeoutMs);
  if (
    !Number.isInteger(timeoutMs)
    || timeoutMs < thresholds.minTimeoutMs
    || timeoutMs > thresholds.maxTimeoutMs
  ) {
    throw new SharedInferencePlaneError(
      "invalid_shared_inference_config",
      `timeoutMs must be an integer between ${thresholds.minTimeoutMs} and ${thresholds.maxTimeoutMs}`,
    );
  }

  return {
    enabled: Boolean(config.enabled),
    backend: config.backend,
    internalEndpointUrl,
    allowedModels,
    maxConcurrentInFlight,
    timeoutMs,
  };
}

export function validateDemandMeasurement(
  measurement: SharedInferenceDemandMeasurement,
  thresholds: SharedInferenceDemandThresholds = DEFAULT_DEMAND_THRESHOLDS,
): SharedInferenceDemandMeasurement {
  if (!measurement || typeof measurement !== "object") {
    throw new SharedInferencePlaneError("invalid_demand_measurement", "Demand measurement is required");
  }
  const measurementId = String(measurement.measurementId ?? "").trim();
  if (!measurementId) {
    throw new SharedInferencePlaneError("invalid_demand_measurement", "measurementId is required");
  }
  const evidenceArtifactRef = String(measurement.evidenceArtifactRef ?? "").trim();
  if (!evidenceArtifactRef) {
    throw new SharedInferencePlaneError("invalid_demand_measurement", "evidenceArtifactRef is required");
  }

  const windowDays = Number(measurement.windowDays);
  if (!Number.isFinite(windowDays) || windowDays < thresholds.minWindowDays) {
    throw new SharedInferencePlaneError(
      "invalid_demand_measurement",
      `Demand measurement window must cover at least ${thresholds.minWindowDays} days`,
    );
  }

  const measuredAtMs = Date.parse(String(measurement.measuredAt ?? ""));
  if (!Number.isFinite(measuredAtMs)) {
    throw new SharedInferencePlaneError("invalid_demand_measurement", "measuredAt must be a valid ISO timestamp");
  }

  const gpuUtilizationPct = Number(measurement.gpuUtilizationPct);
  if (!Number.isFinite(gpuUtilizationPct) || gpuUtilizationPct < 0 || gpuUtilizationPct > 100) {
    throw new SharedInferencePlaneError(
      "invalid_demand_measurement",
      "gpuUtilizationPct must be a finite number between 0 and 100",
    );
  }

  const nonNegativeFields: Array<[string, number]> = [
    ["distinctActiveModels", Number(measurement.distinctActiveModels)],
    ["peakConcurrentRequests", Number(measurement.peakConcurrentRequests)],
    ["p95LatencyMs", Number(measurement.p95LatencyMs)],
    ["latencySloMs", Number(measurement.latencySloMs)],
    ["monthlyHostedCostUsd", Number(measurement.monthlyHostedCostUsd)],
    ["estimatedSelfHostedCostUsd", Number(measurement.estimatedSelfHostedCostUsd)],
  ];
  for (const [name, value] of nonNegativeFields) {
    if (!Number.isFinite(value) || value < 0) {
      throw new SharedInferencePlaneError(
        "invalid_demand_measurement",
        `${name} must be a non-negative finite number (cost/capacity/latency evidence)`,
      );
    }
  }

  return {
    measurementId,
    windowDays,
    measuredAt: new Date(measuredAtMs).toISOString(),
    distinctActiveModels: Math.floor(Number(measurement.distinctActiveModels)),
    peakConcurrentRequests: Math.floor(Number(measurement.peakConcurrentRequests)),
    p95LatencyMs: Number(measurement.p95LatencyMs),
    latencySloMs: Number(measurement.latencySloMs),
    gpuUtilizationPct,
    monthlyHostedCostUsd: Number(measurement.monthlyHostedCostUsd),
    estimatedSelfHostedCostUsd: Number(measurement.estimatedSelfHostedCostUsd),
    dataResidencyRequired: Boolean(measurement.dataResidencyRequired),
    controlledRolloutRequired: Boolean(measurement.controlledRolloutRequired),
    evidenceArtifactRef,
  };
}

export function hashSharedInferenceConfig(config: SharedInferencePlaneConfig): string {
  const canonical = JSON.stringify({
    enabled: config.enabled,
    backend: config.backend,
    internalEndpointUrl: config.internalEndpointUrl,
    allowedModels: [...config.allowedModels].sort(),
    maxConcurrentInFlight: config.maxConcurrentInFlight,
    timeoutMs: config.timeoutMs,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export function computeAdmissionIdempotencyKey(measurementId: string, configHash: string): string {
  return crypto
    .createHash("sha256")
    .update(`${measurementId.trim()}:${configHash}`)
    .digest("hex");
}

export function evaluateSharedInferenceAdmission(
  rawConfig: SharedInferencePlaneConfig,
  rawMeasurement: SharedInferenceDemandMeasurement,
  thresholds: SharedInferenceDemandThresholds = DEFAULT_DEMAND_THRESHOLDS,
  evaluatedAt = new Date().toISOString(),
): SharedInferenceAdmissionVerdict {
  const config = validateSharedInferenceConfig(rawConfig, thresholds);
  const measurement = validateDemandMeasurement(rawMeasurement, thresholds);
  const configHash = hashSharedInferenceConfig(config);
  const idempotencyKey = computeAdmissionIdempotencyKey(measurement.measurementId, configHash);

  const satisfiedDrivers: DemandDriver[] = [];
  const reasons: string[] = [];

  if (measurement.distinctActiveModels >= thresholds.minDistinctModels) {
    satisfiedDrivers.push("multi-model");
    reasons.push(`multi-model demand verified (${measurement.distinctActiveModels} >= ${thresholds.minDistinctModels} active models)`);
  }
  if (
    measurement.peakConcurrentRequests >= thresholds.minPeakConcurrency
    || measurement.gpuUtilizationPct >= thresholds.minGpuUtilizationPct
  ) {
    satisfiedDrivers.push("gpu-concurrency");
    reasons.push(
      `GPU/concurrency demand verified (peak=${measurement.peakConcurrentRequests}, gpuUtil=${measurement.gpuUtilizationPct}%)`,
    );
  }
  if (measurement.latencySloMs > 0 && measurement.p95LatencyMs > measurement.latencySloMs) {
    satisfiedDrivers.push("latency-sla");
    reasons.push(`p95 latency (${measurement.p95LatencyMs}ms) exceeds SLO (${measurement.latencySloMs}ms)`);
  }
  if (measurement.dataResidencyRequired) {
    satisfiedDrivers.push("data-residency");
    reasons.push("data-residency requirement verified");
  }
  if (measurement.controlledRolloutRequired) {
    satisfiedDrivers.push("controlled-rollout");
    reasons.push("controlled model rollout requirement verified");
  }

  if (satisfiedDrivers.length === 0) {
    reasons.push(
      "measured GPU, multi-model, latency SLO, residency, and rollout thresholds were not met; shared inference plane remains deferred",
    );
  }

  return {
    decision: satisfiedDrivers.length > 0 ? "admitted" : "deferred",
    idempotencyKey,
    configHash,
    satisfiedDrivers,
    reasons,
    evaluatedAt,
  };
}
