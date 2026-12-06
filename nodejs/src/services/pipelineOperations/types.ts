import type { RunStatus } from "../../domain/persistence.js";

export const PIPELINE_OPERATION_SCOPE = "pipeline:execute";
export const PIPELINE_OPERATION_MAX_SOURCES = 20;
export const PIPELINE_OPERATION_COOLDOWN_SECONDS = 300;
export const PIPELINE_OPERATION_RATE_LIMIT_PER_HOUR = 6;

export function getPipelineOperationMaxSources(): number {
  const parsed = Number(process.env.PIPELINE_OPERATION_MAX_SOURCES ?? PIPELINE_OPERATION_MAX_SOURCES);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 200 ? parsed : PIPELINE_OPERATION_MAX_SOURCES;
}

export type PipelineOperation = "trigger" | "retry_failed_sources";
export type PipelineOperationCommandStatus =
  | "accepted"
  | "dispatching"
  | "running"
  | "completed"
  | "partial"
  | "failed";

export type PipelineOperator = {
  actorId: string;
  clientId: string;
  scopes: string[];
  tokenId: string;
  expiresAt: string;
};

export type PipelineOperationSource = {
  id: string;
  name: string;
  sourceType: string;
};

export type PipelineOperationRun = {
  runId: string;
  status: RunStatus;
  startedAt: string;
  finishedAt: string | null;
  stage: string | null;
  traceId: string | null;
  counts: {
    itemsIngested: number;
    itemsNormalized: number;
    duplicates: number;
    errors: number;
  };
  sourceOutcomes: Array<{
    sourceId: string;
    errorsCount: number;
    skipped: boolean;
    outcome: string | null;
  }>;
};

export type PipelineOperationCommand = {
  commandId: string;
  operation: PipelineOperation;
  actorId: string;
  clientId: string;
  idempotencyKey: string;
  requestHash: string;
  confirmationHash: string;
  reason: string;
  sourceIds: string[];
  originalRunId: string | null;
  runId: string;
  eventId: string;
  correlationId: string;
  status: PipelineOperationCommandStatus;
  active: boolean;
  acceptedAt: string;
  updatedAt: string;
  dispatchAttempts: number;
  failureCode: string | null;
};

export type PipelineOperationPolicySnapshot = {
  activeCommandId: string | null;
  activeRunId: string | null;
  latestAcceptedAt: string | null;
  acceptedByActorLastHour: number;
};

export type PipelineOperationPreview = {
  ready: boolean;
  operation: PipelineOperation;
  sourceIds: string[];
  sourceCount: number;
  originalRunId: string | null;
  activeCommandId: string | null;
  activeRunId: string | null;
  cooldownRemainingSeconds: number;
  rateLimitRemaining: number;
  blockers: Array<{ code: string }>;
};

export type PreparedPipelineOperation = {
  preview: PipelineOperationPreview;
  requestHash: string;
  confirmationPhrase: string;
};

export type PipelineOperationReceipt = {
  commandId: string;
  operation: PipelineOperation;
  status: PipelineOperationCommandStatus;
  runId: string;
  sourceCount: number;
  originalRunId: string | null;
  correlationId: string;
  acceptedAt: string;
  idempotentReplay: boolean;
};

export type PipelineOperationStatusProjection = PipelineOperationReceipt & {
  updatedAt: string;
  deliveryStatus: "pending" | "processing" | "dispatched" | "failed" | "dead" | "missing";
  dispatchAttempts: number;
  failureCode: string | null;
  run: PipelineOperationRun | null;
};
