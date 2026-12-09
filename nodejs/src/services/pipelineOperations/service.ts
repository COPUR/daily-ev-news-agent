import { createHash, randomUUID } from "node:crypto";
import type { PipelineOperationsRepositoryPort } from "./ports.js";
import {
  getPipelineOperationMaxSources,
  PIPELINE_OPERATION_COOLDOWN_SECONDS,
  PIPELINE_OPERATION_RATE_LIMIT_PER_HOUR,
  PIPELINE_OPERATION_SCOPE,
  type PipelineOperation,
  type PipelineOperationCommand,
  type PipelineOperationPreview,
  type PipelineOperationReceipt,
  type PipelineOperationStatusProjection,
  type PipelineOperator,
  type PreparedPipelineOperation,
} from "./types.js";

export type PipelineOperationPreviewInput = {
  operation: PipelineOperation;
  sourceIds?: string[];
  originalRunId?: string;
};

export type PipelineOperationCommandInput = PipelineOperationPreviewInput & {
  idempotencyKey: string;
  reason: string;
};

type IdFactory = { commandId(): string; runId(): string; correlationId(): string };

export class PipelineOperationError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "PipelineOperationError";
  }
}

function boundedText(raw: unknown, label: string, min: number, max: number, pattern?: RegExp): string {
  const value = String(raw || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (value.length < min || value.length > max || (pattern && !pattern.test(value))) {
    throw new PipelineOperationError("pipeline_input_invalid", `${label} is invalid.`);
  }
  return value;
}

function sourceIds(raw: unknown): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new PipelineOperationError("pipeline_input_invalid", "sourceIds must be an array.");
  const values = [...new Set(raw.map((value) => boundedText(value, "sourceId", 1, 120, /^[a-zA-Z0-9._:-]+$/)))].sort();
  const maxSources = getPipelineOperationMaxSources();
  if (values.length > maxSources) {
    throw new PipelineOperationError("pipeline_source_limit", `At most ${maxSources} sources are allowed.`);
  }
  return values;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function toReceipt(command: PipelineOperationCommand, idempotentReplay: boolean): PipelineOperationReceipt {
  return {
    commandId: command.commandId,
    operation: command.operation,
    status: command.status,
    runId: command.runId,
    sourceCount: command.sourceIds.length,
    originalRunId: command.originalRunId,
    correlationId: command.correlationId,
    acceptedAt: command.acceptedAt,
    idempotentReplay,
  };
}

export class PipelineOperationsService {
  constructor(
    private readonly repository: PipelineOperationsRepositoryPort,
    private readonly now: () => Date = () => new Date(),
    private readonly ids: IdFactory = {
      commandId: () => randomUUID(),
      runId: () => randomUUID(),
      correlationId: () => randomUUID(),
    },
  ) {}

  private assertAuthorized(operator: PipelineOperator): void {
    if (!operator.scopes.includes(PIPELINE_OPERATION_SCOPE)) {
      throw new PipelineOperationError("pipeline_scope_required", `Operator lacks ${PIPELINE_OPERATION_SCOPE} scope.`);
    }
    boundedText(operator.actorId, "actorId", 2, 120, /^[a-zA-Z0-9._:@-]+$/);
    boundedText(operator.clientId, "clientId", 2, 120, /^[a-zA-Z0-9._:@-]+$/);
  }

  private async normalizedSources(input: PipelineOperationPreviewInput): Promise<{ ids: string[]; originalRunId: string | null }> {
    if (input.operation === "retry_failed_sources") {
      const originalRunId = boundedText(input.originalRunId, "originalRunId", 8, 120, /^[a-zA-Z0-9._:-]+$/);
      if (input.sourceIds?.length) {
        throw new PipelineOperationError("pipeline_retry_sources_immutable", "Retry source IDs are derived from the original run.");
      }
      const run = await this.repository.findRun(originalRunId);
      if (!run) throw new PipelineOperationError("pipeline_run_not_found", "Original pipeline run was not found.");
      const failedIds = [...new Set(run.sourceOutcomes
        .filter((item) => item.errorsCount > 0 || item.outcome === "failed")
        .map((item) => item.sourceId)
        .filter(Boolean))].sort();
      if (!failedIds.length) throw new PipelineOperationError("pipeline_no_failed_sources", "Original run has no failed sources to retry.");
      const maxSources = getPipelineOperationMaxSources();
      if (failedIds.length > maxSources) {
        throw new PipelineOperationError("pipeline_source_limit", "Original run failed-source set exceeds the retry limit.");
      }
      const enabled = await this.repository.listEnabledSources(failedIds, maxSources + 1);
      if (enabled.length !== failedIds.length) {
        throw new PipelineOperationError("pipeline_sources_unavailable", "One or more failed sources are no longer enabled.");
      }
      return { ids: failedIds, originalRunId };
    }

    if (input.originalRunId != null) {
      throw new PipelineOperationError("pipeline_input_invalid", "originalRunId is only valid for failed-source retries.");
    }
    const maxSources = getPipelineOperationMaxSources();
    const requested = sourceIds(input.sourceIds);
    const enabled = await this.repository.listEnabledSources(
      requested.length ? requested : null,
      maxSources + 1,
    );
    if (enabled.length === 0) throw new PipelineOperationError("pipeline_no_enabled_sources", "No enabled sources are available.");
    if (enabled.length > maxSources) {
      throw new PipelineOperationError("pipeline_source_limit", "Enabled source count exceeds the manual-run limit; select a subset.");
    }
    const enabledIds = enabled.map((item) => item.id).sort();
    if (requested.length && (enabledIds.length !== requested.length || enabledIds.some((id, index) => id !== requested[index]))) {
      throw new PipelineOperationError("pipeline_sources_unavailable", "One or more requested sources are not enabled.");
    }
    return { ids: enabledIds, originalRunId: null };
  }

  async preview(operator: PipelineOperator, input: PipelineOperationPreviewInput): Promise<PipelineOperationPreview> {
    this.assertAuthorized(operator);
    const normalized = await this.normalizedSources(input);
    const now = this.now();
    const snapshot = await this.repository.policySnapshot(operator.actorId, now.toISOString());
    const latestAcceptedMs = snapshot.latestAcceptedAt ? new Date(snapshot.latestAcceptedAt).getTime() : 0;
    const cooldownRemainingSeconds = latestAcceptedMs
      ? Math.max(0, Math.ceil((latestAcceptedMs + PIPELINE_OPERATION_COOLDOWN_SECONDS * 1000 - now.getTime()) / 1000))
      : 0;
    const blockers: Array<{ code: string }> = [];
    if (snapshot.activeCommandId) blockers.push({ code: "pipeline_active_command" });
    if (snapshot.activeRunId) blockers.push({ code: "pipeline_active_run" });
    if (cooldownRemainingSeconds > 0) blockers.push({ code: "pipeline_cooldown" });
    if (snapshot.acceptedByActorLastHour >= PIPELINE_OPERATION_RATE_LIMIT_PER_HOUR) blockers.push({ code: "pipeline_rate_limited" });
    return {
      ready: blockers.length === 0,
      operation: input.operation,
      sourceIds: normalized.ids,
      sourceCount: normalized.ids.length,
      originalRunId: normalized.originalRunId,
      activeCommandId: snapshot.activeCommandId,
      activeRunId: snapshot.activeRunId,
      cooldownRemainingSeconds,
      rateLimitRemaining: Math.max(0, PIPELINE_OPERATION_RATE_LIMIT_PER_HOUR - snapshot.acceptedByActorLastHour),
      blockers,
    };
  }

  async prepare(operator: PipelineOperator, input: PipelineOperationCommandInput): Promise<PreparedPipelineOperation> {
    const idempotencyKey = boundedText(input.idempotencyKey, "idempotencyKey", 12, 120, /^[a-zA-Z0-9._:-]+$/);
    const reason = boundedText(input.reason, "reason", 5, 240);
    const preview = await this.preview(operator, input);
    const requestHash = sha256(JSON.stringify({
      operation: preview.operation,
      sourceIds: preview.sourceIds,
      originalRunId: preview.originalRunId,
      reason,
    }));
    const existing = await this.repository.findIdempotentCommand({
      actorId: operator.actorId,
      operation: input.operation,
      idempotencyKey,
    });
    if (existing && existing.requestHash !== requestHash) {
      throw new PipelineOperationError("pipeline_idempotency_conflict", "Idempotency key was already used for a different request.");
    }
    return {
      preview: existing ? { ...preview, ready: true, blockers: [] } : preview,
      requestHash,
      confirmationPhrase: `RUN_PIPELINE|${preview.operation}|${idempotencyKey}|${requestHash}`,
    };
  }

  async prepareMutation(operator: PipelineOperator, input: PipelineOperationCommandInput): Promise<PreparedPipelineOperation> {
    const prepared = await this.prepare(operator, input);
    if (prepared.preview.ready) return prepared;
    const code = prepared.preview.blockers[0]?.code || "pipeline_policy_blocked";
    await this.repository.recordRejectedDecision({
      actorId: operator.actorId,
      clientId: operator.clientId,
      operation: input.operation,
      reasonCode: code,
      occurredAt: this.now().toISOString(),
    });
    throw new PipelineOperationError(code, "Pipeline operation is blocked by server policy.");
  }

  async accept(operator: PipelineOperator, input: PipelineOperationCommandInput, confirmation: string): Promise<PipelineOperationReceipt> {
    const prepared = await this.prepareMutation(operator, input);
    if (String(confirmation || "") !== prepared.confirmationPhrase) {
      await this.repository.recordRejectedDecision({
        actorId: operator.actorId,
        clientId: operator.clientId,
        operation: input.operation,
        reasonCode: "pipeline_confirmation_mismatch",
        occurredAt: this.now().toISOString(),
      });
      throw new PipelineOperationError("pipeline_confirmation_mismatch", "Action-time pipeline confirmation did not match.");
    }

    const acceptedAt = this.now().toISOString();
    const commandId = this.ids.commandId();
    const command: PipelineOperationCommand = {
      commandId,
      operation: input.operation,
      actorId: operator.actorId,
      clientId: operator.clientId,
      idempotencyKey: boundedText(input.idempotencyKey, "idempotencyKey", 12, 120, /^[a-zA-Z0-9._:-]+$/),
      requestHash: prepared.requestHash,
      confirmationHash: sha256(confirmation),
      reason: boundedText(input.reason, "reason", 5, 240),
      sourceIds: prepared.preview.sourceIds,
      originalRunId: prepared.preview.originalRunId,
      runId: this.ids.runId(),
      eventId: `pipeline_operation_${commandId}`,
      correlationId: this.ids.correlationId(),
      status: "accepted",
      active: true,
      acceptedAt,
      updatedAt: acceptedAt,
      dispatchAttempts: 0,
      failureCode: null,
    };
    const result = await this.repository.acceptCommand({
      command,
      cooldownSeconds: PIPELINE_OPERATION_COOLDOWN_SECONDS,
      rateLimitPerHour: PIPELINE_OPERATION_RATE_LIMIT_PER_HOUR,
    });
    if (result.outcome === "accepted" || result.outcome === "reused") {
      return toReceipt(result.command, result.outcome === "reused");
    }
    const codeByOutcome = {
      idempotency_conflict: "pipeline_idempotency_conflict",
      active_conflict: "pipeline_active_command",
      cooldown: "pipeline_cooldown",
      rate_limited: "pipeline_rate_limited",
      sources_invalid: "pipeline_sources_unavailable",
    } as const;
    throw new PipelineOperationError(codeByOutcome[result.outcome], "Pipeline command was rejected by the authoritative transaction.");
  }

  async status(operator: PipelineOperator, commandIdRaw: string): Promise<PipelineOperationStatusProjection> {
    this.assertAuthorized(operator);
    const commandId = boundedText(commandIdRaw, "commandId", 12, 160, /^[a-zA-Z0-9._:-]+$/);
    const command = await this.repository.findCommand(commandId);
    if (!command || command.actorId !== operator.actorId) {
      throw new PipelineOperationError("pipeline_command_not_found", "Pipeline command was not found.");
    }
    const [deliveryStatus, run] = await Promise.all([
      this.repository.deliveryStatus(command.eventId),
      this.repository.findRun(command.runId),
    ]);
    return {
      ...toReceipt(command, false),
      updatedAt: command.updatedAt,
      deliveryStatus,
      dispatchAttempts: command.dispatchAttempts,
      failureCode: command.failureCode,
      run,
    };
  }
}
