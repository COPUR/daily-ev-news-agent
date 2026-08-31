import type {
  PipelineOperationCommand,
  PipelineOperationPolicySnapshot,
  PipelineOperationRun,
  PipelineOperationSource,
} from "./types.js";

export type PipelineOperationAcceptResult =
  | { outcome: "accepted" | "reused"; command: PipelineOperationCommand }
  | { outcome: "idempotency_conflict" | "active_conflict" | "cooldown" | "rate_limited" | "sources_invalid" };

export interface PipelineOperationsRepositoryPort {
  listEnabledSources(sourceIds: string[] | null, limit: number): Promise<PipelineOperationSource[]>;
  findRun(runId: string): Promise<PipelineOperationRun | null>;
  policySnapshot(actorId: string, now: string): Promise<PipelineOperationPolicySnapshot>;
  acceptCommand(input: {
    command: PipelineOperationCommand;
    cooldownSeconds: number;
    rateLimitPerHour: number;
  }): Promise<PipelineOperationAcceptResult>;
  findIdempotentCommand(input: { actorId: string; operation: string; idempotencyKey: string }): Promise<PipelineOperationCommand | null>;
  findCommand(commandId: string): Promise<PipelineOperationCommand | null>;
  deliveryStatus(eventId: string): Promise<"pending" | "processing" | "dispatched" | "failed" | "dead" | "missing">;
  recordRejectedDecision(input: {
    actorId: string;
    clientId: string;
    operation: string;
    reasonCode: string;
    occurredAt: string;
  }): Promise<void>;
}

export interface PipelineOperationsDispatchRepositoryPort {
  recoverStaleClaims(input: { now: string; claimTtlMs: number }): Promise<number>;
  reconcileRuns(now: string): Promise<number>;
  claimNext(input: { consumerId: string; now: string }): Promise<PipelineOperationCommand | null>;
  markRunning(input: { commandId: string; consumerId: string; occurredAt: string }): Promise<void>;
  markDispatchFailed(input: {
    commandId: string;
    consumerId: string;
    occurredAt: string;
    retryAt: string;
    terminal: boolean;
    failureCode: string;
  }): Promise<void>;
}

export interface PipelineExecutionPort {
  startRun(input: { runId: string; sourceIds: string[] }): Promise<void>;
}
