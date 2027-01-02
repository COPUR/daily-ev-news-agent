import { createHash } from "node:crypto";
import { createCanonicalEventEnvelope } from "../eventing/envelope.js";
import {
  OPTIMISATION_DIMENSIONS,
  type CreateExperimentCommand,
  type ExperimentVariantSpec,
  type OptimisationDimension,
  type PromptPatchSpec,
  type SelfOptimisationOutboxEvent,
  type TrendWeights,
  type TuningSnapshot,
  type VariantMetricSample,
} from "./types.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const TREND_WEIGHT_KEYS = ["novelty", "engagementVelocity", "sourceAuthority", "turkiyeRelevance"] as const;
const MAX_ID_LENGTH = 128;
const MAX_LABEL_LENGTH = 160;
const MAX_TEXT_LENGTH = 512;
const MAX_VARIANT_CONFIG_KEYS = 16;

export type SelfOptimisationErrorCode =
  | "self_optimisation_disabled"
  | "invalid_experiment"
  | "experiment_not_found"
  | "experiment_already_concluded"
  | "invalid_variant"
  | "tuning_version_not_found";

export const DEFAULT_TREND_WEIGHTS: TrendWeights = {
  novelty: 0.3,
  engagementVelocity: 0.3,
  sourceAuthority: 0.25,
  turkiyeRelevance: 0.15,
};

/** Domain error raised on invalid experiment commands, missing versions, or disabled kill-switch. */
export class SelfOptimisationError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: SelfOptimisationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SelfOptimisationError";
  }
}

export function assertValidDimension(raw: unknown): OptimisationDimension {
  const value = String(raw || "").trim() as OptimisationDimension;
  if (!(OPTIMISATION_DIMENSIONS as readonly string[]).includes(value)) {
    throw new SelfOptimisationError(400, "invalid_experiment", `Unsupported optimisation dimension '${String(raw)}'`);
  }
  return value;
}

export function assertNonEmptyText(raw: unknown, field: string, maxLen = MAX_ID_LENGTH): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) {
    throw new SelfOptimisationError(400, "invalid_experiment", `${field} is required`);
  }
  if (/[\u0000-\u001F\u007F]/.test(value)) {
    throw new SelfOptimisationError(400, "invalid_experiment", `${field} contains control characters`);
  }
  if (value.length > maxLen) {
    throw new SelfOptimisationError(400, "invalid_experiment", `${field} exceeds maximum length of ${maxLen}`);
  }
  return value;
}

function assertSafeObjectKey(key: string, field: string): string {
  const normalized = assertNonEmptyText(key, field, MAX_ID_LENGTH);
  if (FORBIDDEN_KEYS.has(normalized) || !/^[A-Za-z0-9._:-]+$/.test(normalized)) {
    throw new SelfOptimisationError(400, "invalid_experiment", `${field} contains unsafe key '${normalized}'`);
  }
  return normalized;
}

function validateVariantSpec(raw: unknown, field: string): ExperimentVariantSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SelfOptimisationError(400, "invalid_experiment", `${field} must be an object`);
  }
  const spec = raw as ExperimentVariantSpec;
  const variantId = assertNonEmptyText(spec.variantId, `${field}.variantId`, MAX_ID_LENGTH);
  const label = assertNonEmptyText(spec.label, `${field}.label`, MAX_LABEL_LENGTH);
  const rawConfig = spec.config ?? {};
  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    throw new SelfOptimisationError(400, "invalid_experiment", `${field}.config must be an object`);
  }
  const entries = Object.entries(rawConfig);
  if (entries.length > MAX_VARIANT_CONFIG_KEYS) {
    throw new SelfOptimisationError(400, "invalid_experiment", `${field}.config exceeds ${MAX_VARIANT_CONFIG_KEYS} keys`);
  }
  const safeConfig: Record<string, unknown> = {};
  for (const [k, v] of entries) {
    if (FORBIDDEN_KEYS.has(k)) {
      throw new SelfOptimisationError(400, "invalid_experiment", `${field}.config contains forbidden key '${k}'`);
    }
    safeConfig[k] = v;
  }
  return { variantId, label, config: safeConfig };
}

function validatePromptPatch(raw: unknown): PromptPatchSpec | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new SelfOptimisationError(400, "invalid_experiment", "promptPatch must be an object");
  }
  const patch = raw as PromptPatchSpec;
  return {
    templateId: assertSafeObjectKey(patch.templateId, "promptPatch.templateId"),
    systemHint: assertNonEmptyText(patch.systemHint, "promptPatch.systemHint", MAX_TEXT_LENGTH),
  };
}

export function validateCreateExperimentCommand(cmd: CreateExperimentCommand): {
  idempotencyKey: string;
  experimentId: string;
  dimension: OptimisationDimension;
  hypothesis: string;
  controlVariant: ExperimentVariantSpec;
  treatmentVariant: ExperimentVariantSpec;
  weightOverrides: Partial<TrendWeights> | null;
  promptPatch: PromptPatchSpec | null;
} {
  const idempotencyKey = assertNonEmptyText(cmd.idempotencyKey, "idempotencyKey", MAX_ID_LENGTH);
  const experimentId = assertNonEmptyText(cmd.experimentId, "experimentId", MAX_ID_LENGTH);
  const dimension = assertValidDimension(cmd.dimension);
  const hypothesis = assertNonEmptyText(cmd.hypothesis, "hypothesis", MAX_TEXT_LENGTH);
  const controlVariant = validateVariantSpec(cmd.controlVariant, "controlVariant");
  const treatmentVariant = validateVariantSpec(cmd.treatmentVariant, "treatmentVariant");
  if (controlVariant.variantId === treatmentVariant.variantId) {
    throw new SelfOptimisationError(400, "invalid_experiment", "controlVariant and treatmentVariant must differ");
  }
  const weightOverrides = validateWeightOverrides(cmd.weightOverrides);
  const promptPatch = validatePromptPatch(cmd.promptPatch);
  return {
    idempotencyKey,
    experimentId,
    dimension,
    hypothesis,
    controlVariant,
    treatmentVariant,
    weightOverrides,
    promptPatch,
  };
}

export function validateWeightOverrides(
  overrides: Partial<TrendWeights> | null | undefined,
): Partial<TrendWeights> | null {
  if (overrides === undefined || overrides === null) return null;
  if (typeof overrides !== "object" || Array.isArray(overrides)) {
    throw new SelfOptimisationError(400, "invalid_experiment", "weightOverrides must be an object");
  }
  const safe: Partial<TrendWeights> = {};
  const allowed = new Set<string>(TREND_WEIGHT_KEYS);
  for (const [k, v] of Object.entries(overrides as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k) || !allowed.has(k)) {
      throw new SelfOptimisationError(400, "invalid_experiment", `Unsupported weightOverride key '${k}'`);
    }
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new SelfOptimisationError(400, "invalid_experiment", `Invalid weight override for ${k}`);
    }
    safe[k as keyof TrendWeights] = v;
  }
  return safe;
}

/** Deterministically assigns a subject to control or treatment using SHA-256 bucketing. */
export function selectDeterministicVariantId(args: {
  experimentId: string;
  subjectId: string;
  controlVariantId: string;
  treatmentVariantId: string;
}): string {
  const digest = createHash("sha256")
    .update(`${args.experimentId}:${args.subjectId}`)
    .digest();
  return digest[0]! % 2 === 0 ? args.controlVariantId : args.treatmentVariantId;
}

export function mergeTrendWeights(
  base: TrendWeights,
  overrides: Partial<TrendWeights> | null | undefined,
): TrendWeights {
  const validated = validateWeightOverrides(overrides);
  const merged: TrendWeights = { ...base };
  if (validated) {
    for (const key of TREND_WEIGHT_KEYS) {
      const val = validated[key];
      if (val !== undefined) {
        merged[key] = val;
      }
    }
  }
  const sum = merged.novelty + merged.engagementVelocity + merged.sourceAuthority + merged.turkiyeRelevance;
  if (!Number.isFinite(sum) || sum <= 0 || sum > 2) {
    throw new SelfOptimisationError(400, "invalid_experiment", "Merged trend weight sum must stay in (0, 2]");
  }
  return merged;
}

export function cloneSafePromptTemplates(
  existing: Record<string, string>,
  patch?: PromptPatchSpec | null,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(existing)) {
    if (!FORBIDDEN_KEYS.has(k) && typeof v === "string") {
      next[k] = v;
    }
  }
  if (patch) {
    const safeId = assertSafeObjectKey(patch.templateId, "promptPatch.templateId");
    next[safeId] = assertNonEmptyText(patch.systemHint, "promptPatch.systemHint", MAX_TEXT_LENGTH);
  }
  return next;
}

export function validateMetricSamples(
  metricsByVariant: Record<string, VariantMetricSample>,
  winnerVariantId: string,
): void {
  if (!metricsByVariant || typeof metricsByVariant !== "object" || Array.isArray(metricsByVariant)) {
    throw new SelfOptimisationError(400, "invalid_variant", "metricsByVariant must be an object");
  }
  if (!Object.prototype.hasOwnProperty.call(metricsByVariant, winnerVariantId) || FORBIDDEN_KEYS.has(winnerVariantId)) {
    throw new SelfOptimisationError(400, "invalid_variant", `Valid metrics required for winner '${winnerVariantId}'`);
  }
  for (const [variantId, sample] of Object.entries(metricsByVariant)) {
    if (FORBIDDEN_KEYS.has(variantId)) {
      throw new SelfOptimisationError(400, "invalid_variant", `Forbidden variant key '${variantId}'`);
    }
    if (
      !sample ||
      typeof sample !== "object" ||
      typeof sample.impressions !== "number" ||
      !Number.isFinite(sample.impressions) ||
      sample.impressions <= 0 ||
      typeof sample.engagements !== "number" ||
      !Number.isFinite(sample.engagements) ||
      sample.engagements < 0 ||
      sample.engagements > sample.impressions
    ) {
      throw new SelfOptimisationError(400, "invalid_variant", `Valid metrics required for variant '${variantId}'`);
    }
  }
}

export function createBaselineTuningSnapshot(now: Date): TuningSnapshot {
  return {
    version: 1,
    trendWeights: { ...DEFAULT_TREND_WEIGHTS },
    promptTemplates: {},
    sourceExperimentId: null,
    restoredFromVersion: null,
    actor: "system",
    reason: "baseline",
    createdAt: now.toISOString(),
  };
}

export function buildSelfOptimisationOutboxEvent(args: {
  topic: "experiment.assigned.v1" | "experiment.concluded.v1";
  idempotencyKey: string;
  experimentId: string;
  payload: Record<string, unknown>;
  offset: number;
  now: Date;
}): SelfOptimisationOutboxEvent {
  const occurredAt = args.now.toISOString();
  const eventId = `opt_${createHash("sha256")
    .update(`${args.topic}:${args.idempotencyKey}`)
    .digest("hex")
    .slice(0, 24)}`;
  const envelope = createCanonicalEventEnvelope({
    topic: args.topic,
    key: args.experimentId,
    aggregateId: args.experimentId,
    correlationId: args.experimentId,
    idempotencyKey: args.idempotencyKey,
    eventId,
    eventIdPrefix: "opt_",
    schemaVersion: 1,
    aggregateVersion: null,
    offset: args.offset,
    occurredAt,
    payload: args.payload,
  });
  return {
    ...envelope,
    headers: {
      ce_specversion: "1.0",
      ce_id: envelope.eventId,
      ce_source: "daily-ev-news-agent/self-optimisation",
      ce_type: args.topic,
      ce_subject: args.experimentId,
      ce_time: occurredAt,
      ce_datacontenttype: "application/json",
    },
  };
}
