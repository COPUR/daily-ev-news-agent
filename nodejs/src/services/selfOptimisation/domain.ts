import { createHash } from "node:crypto";
import { createCanonicalEventEnvelope } from "../eventing/envelope.js";
import {
  OPTIMISATION_DIMENSIONS,
  type CreateExperimentCommand,
  type OptimisationDimension,
  type SelfOptimisationOutboxEvent,
  type TrendWeights,
  type TuningSnapshot,
  type VariantMetricSample,
} from "./types.js";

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

export function assertNonEmptyText(raw: unknown, field: string): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) {
    throw new SelfOptimisationError(400, "invalid_experiment", `${field} is required`);
  }
  return value;
}

export function validateCreateExperimentCommand(cmd: CreateExperimentCommand): {
  idempotencyKey: string;
  experimentId: string;
  dimension: OptimisationDimension;
  hypothesis: string;
} {
  const idempotencyKey = assertNonEmptyText(cmd.idempotencyKey, "idempotencyKey");
  const experimentId = assertNonEmptyText(cmd.experimentId, "experimentId");
  const dimension = assertValidDimension(cmd.dimension);
  const hypothesis = assertNonEmptyText(cmd.hypothesis, "hypothesis");
  const ctrlId = assertNonEmptyText(cmd.controlVariant?.variantId, "controlVariant.variantId");
  const treatId = assertNonEmptyText(cmd.treatmentVariant?.variantId, "treatmentVariant.variantId");
  if (ctrlId === treatId) {
    throw new SelfOptimisationError(400, "invalid_experiment", "controlVariant and treatmentVariant must differ");
  }
  return { idempotencyKey, experimentId, dimension, hypothesis };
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
  if (!overrides) return { ...base };
  const merged: TrendWeights = { ...base };
  for (const key of ["novelty", "engagementVelocity", "sourceAuthority", "turkiyeRelevance"] as const) {
    const val = overrides[key];
    if (typeof val === "number") {
      if (!Number.isFinite(val) || val < 0 || val > 1) {
        throw new SelfOptimisationError(400, "invalid_experiment", `Invalid weight override for ${key}`);
      }
      merged[key] = val;
    }
  }
  return merged;
}

export function validateMetricSamples(
  metricsByVariant: Record<string, VariantMetricSample>,
  winnerVariantId: string,
): void {
  const sample = metricsByVariant?.[winnerVariantId];
  if (!sample || !Number.isFinite(sample.impressions) || sample.impressions < 0 || !Number.isFinite(sample.engagements) || sample.engagements < 0) {
    throw new SelfOptimisationError(400, "invalid_variant", `Valid metrics required for winner '${winnerVariantId}'`);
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
