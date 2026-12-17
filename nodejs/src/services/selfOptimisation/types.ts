import type { CanonicalEventEnvelope } from "../eventing/envelope.js";

export const OPTIMISATION_DIMENSIONS = ["topics", "titles", "thumbnails", "posting_time"] as const;
export type OptimisationDimension = (typeof OPTIMISATION_DIMENSIONS)[number];

export const SELF_OPTIMISATION_IO_BUDGETS = {
  createExperiment: { maxReads: 3, maxWrites: 2 },
  assignSubject: { maxReads: 4, maxWrites: 2 },
  concludeExperiment: { maxReads: 3, maxWrites: 3 },
  rollbackTuning: { maxReads: 3, maxWrites: 2 },
} as const;

export interface SelfOptimisationTelemetryEvent {
  op: "createExperiment" | "assignSubject" | "concludeExperiment" | "rollbackTuning";
  durationMs: number;
  ioReads: number;
  ioWrites: number;
  ok: boolean;
  errorCode: string | null;
}

export type ExperimentStatus = "running" | "concluded";

export interface ExperimentVariantSpec {
  variantId: string;
  label: string;
  config: Record<string, unknown>;
}

export interface TrendWeights {
  novelty: number;
  engagementVelocity: number;
  sourceAuthority: number;
  turkiyeRelevance: number;
}

export interface PromptPatchSpec {
  templateId: string;
  systemHint: string;
}

export interface TuningSnapshot {
  version: number;
  trendWeights: TrendWeights;
  promptTemplates: Record<string, string>;
  sourceExperimentId: string | null;
  restoredFromVersion: number | null;
  actor: string;
  reason: string;
  createdAt: string;
}

export interface ExperimentRecord {
  experimentId: string;
  dimension: OptimisationDimension;
  hypothesis: string;
  status: ExperimentStatus;
  controlVariant: ExperimentVariantSpec;
  treatmentVariant: ExperimentVariantSpec;
  weightOverrides: Partial<TrendWeights> | null;
  promptPatch: PromptPatchSpec | null;
  winnerVariantId: string | null;
  appliedTuningVersion: number | null;
  createdAt: string;
  concludedAt: string | null;
  deduplicated?: boolean;
}

export interface CreateExperimentCommand {
  idempotencyKey: string;
  experimentId: string;
  dimension: OptimisationDimension;
  hypothesis: string;
  controlVariant: ExperimentVariantSpec;
  treatmentVariant: ExperimentVariantSpec;
  weightOverrides?: Partial<TrendWeights>;
  promptPatch?: PromptPatchSpec;
}

export interface AssignSubjectCommand {
  idempotencyKey: string;
  experimentId: string;
  subjectId: string;
}

export interface ExperimentAssignment {
  experimentId: string;
  subjectId: string;
  variantId: string;
  assignedAt: string;
  deduplicated: boolean;
}

export interface VariantMetricSample {
  impressions: number;
  engagements: number;
}

export interface ConcludeExperimentCommand {
  idempotencyKey: string;
  experimentId: string;
  winnerVariantId: string;
  metricsByVariant: Record<string, VariantMetricSample>;
  actor: string;
}

export interface RollbackTuningCommand {
  idempotencyKey: string;
  targetVersion: number;
  actor: string;
  reason: string;
}

export interface SelfOptimisationCloudEventsHeaders {
  ce_specversion: "1.0";
  ce_id: string;
  ce_source: "daily-ev-news-agent/self-optimisation";
  ce_type: "experiment.assigned.v1" | "experiment.concluded.v1";
  ce_subject: string;
  ce_time: string;
  ce_datacontenttype: "application/json";
}

export type SelfOptimisationOutboxEvent = CanonicalEventEnvelope<
  Record<string, unknown>,
  "experiment.assigned.v1" | "experiment.concluded.v1"
> & {
  headers: SelfOptimisationCloudEventsHeaders;
};
