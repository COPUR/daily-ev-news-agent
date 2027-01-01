import { randomUUID } from "node:crypto";
import mongoose, { type ClientSession } from "mongoose";
import { env } from "../../config/env.js";
import type {
  PipelineOperationAcceptResult,
  PipelineOperationsDispatchRepositoryPort,
  PipelineOperationsRepositoryPort,
} from "../../services/pipelineOperations/ports.js";
import type {
  PipelineOperationCommand,
  PipelineOperationPolicySnapshot,
  PipelineOperationRun,
  PipelineOperationSource,
} from "../../services/pipelineOperations/types.js";
import { createCanonicalEventEnvelope } from "../../services/eventing/envelope.js";
import { withMongoTransaction } from "./connection.js";
import {
  EventOutboxModel,
  PipelineOperationAuditModel,
  PipelineOperationCommandModel,
  PipelineLogModel,
  PipelineRunModel,
  SourceModel,
} from "./models.js";

const PIPELINE_OPERATION_TOPIC = "pipeline.operation.requested.v1";
const ACTIVE_RUN_STATUSES = ["running"] as const;

function iso(raw: unknown): string {
  const date = raw instanceof Date ? raw : new Date(String(raw || ""));
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function nullableIso(raw: unknown): string | null {
  return raw ? iso(raw) || null : null;
}

function duplicateKey(error: unknown): boolean {
  return Number((error as { code?: number })?.code) === 11000;
}

function commandFromDocument(row: any): PipelineOperationCommand {
  return {
    commandId: String(row.commandId),
    operation: row.operation,
    actorId: String(row.actorId),
    clientId: String(row.clientId),
    idempotencyKey: String(row.idempotencyKey),
    requestHash: String(row.requestHash),
    confirmationHash: String(row.confirmationHash),
    reason: String(row.reason),
    sourceIds: Array.isArray(row.sourceIds) ? row.sourceIds.map(String) : [],
    originalRunId: row.originalRunId == null ? null : String(row.originalRunId),
    runId: String(row.runId),
    eventId: String(row.eventId),
    correlationId: String(row.correlationId),
    status: row.status,
    active: Boolean(row.active),
    acceptedAt: iso(row.acceptedAt),
    updatedAt: iso(row.updatedAt || row.acceptedAt),
    dispatchAttempts: Number(row.dispatchAttempts || 0),
    failureCode: row.failureCode == null ? null : String(row.failureCode),
  };
}

function sourceOutcomes(summaryRaw: unknown): PipelineOperationRun["sourceOutcomes"] {
  const summary = summaryRaw && typeof summaryRaw === "object" ? summaryRaw as Record<string, unknown> : {};
  const sources = Array.isArray(summary.sources) ? summary.sources : [];
  return sources.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const item = raw as Record<string, unknown>;
    const sourceId = String(item.sourceId || "").trim();
    if (!sourceId) return [];
    return [{
      sourceId,
      errorsCount: Array.isArray(item.errors) ? item.errors.length : Math.max(0, Number(item.errorsCount || 0)),
      skipped: Boolean(item.skipped),
      outcome: item.outcome == null ? null : String(item.outcome),
    }];
  });
}

function runFromDocument(row: any, latestStage: string | null): PipelineOperationRun {
  return {
    runId: String(row._id),
    status: row.status,
    startedAt: iso(row.startedAt),
    finishedAt: nullableIso(row.finishedAt),
    stage: latestStage,
    traceId: row.traceId == null ? null : String(row.traceId),
    counts: {
      itemsIngested: Number(row.itemsIngested || 0),
      itemsNormalized: Number(row.itemsNormalized || 0),
      duplicates: Number(row.duplicatesCount || 0),
      errors: Number(row.errorsCount || 0),
    },
    sourceOutcomes: sourceOutcomes(row.summary),
  };
}

function commandDocument(command: PipelineOperationCommand) {
  return {
    ...command,
    activeSlot: "manual",
    acceptedAt: new Date(command.acceptedAt),
    nextDispatchAt: new Date(command.acceptedAt),
    claimedBy: null,
    claimedAt: null,
  };
}

async function createAudit(
  input: {
    commandId: string | null;
    runId?: string | null;
    correlationId?: string | null;
    traceId?: string | null;
    actorId: string;
    clientId: string;
    operation: string;
    decision: "accepted" | "rejected" | "dispatch_started" | "run_started" | "completed" | "failed";
    reasonCode: string;
    requestHash: string | null;
    occurredAt: Date;
  },
  session?: ClientSession,
): Promise<void> {
  await PipelineOperationAuditModel.create([{
    auditId: `pipeline_audit_${randomUUID()}`,
    ...input,
    runId: input.runId ?? null,
    correlationId: input.correlationId ?? null,
    traceId: input.traceId ?? null,
  }], session ? { session } : undefined);
}

export class MongoPipelineOperationsRepository implements PipelineOperationsRepositoryPort, PipelineOperationsDispatchRepositoryPort {
  async listEnabledSources(sourceIds: string[] | null, limit: number): Promise<PipelineOperationSource[]> {
    if (sourceIds?.some((id) => !mongoose.isValidObjectId(id))) return [];
    const query = sourceIds?.length
      ? { enabled: true, _id: { $in: sourceIds } }
      : { enabled: true };
    const rows = await SourceModel.find(query)
      .select({ _id: 1, name: 1, sourceType: 1 })
      .sort({ priority: 1, _id: 1 })
      .limit(Math.max(1, Math.min(100, Math.floor(limit))))
      .lean() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row._id),
      name: String(row.name),
      sourceType: String(row.sourceType),
    }));
  }

  async findRun(runId: string): Promise<PipelineOperationRun | null> {
    const [row, latestLog] = await Promise.all([
      PipelineRunModel.findById(runId)
        .select({
          _id: 1,
          status: 1,
          startedAt: 1,
          finishedAt: 1,
          itemsIngested: 1,
          itemsNormalized: 1,
          duplicatesCount: 1,
          errorsCount: 1,
          traceId: 1,
          summary: 1,
        })
        .lean(),
      PipelineLogModel.findOne({ runId }).sort({ ts: -1, _id: -1 }).select({ step: 1 }).lean(),
    ]);
    return row ? runFromDocument(row, latestLog ? String((latestLog as any).step) : null) : null;
  }

  async policySnapshot(actorId: string, nowRaw: string): Promise<PipelineOperationPolicySnapshot> {
    const now = new Date(nowRaw);
    const oneHourAgo = new Date(now.getTime() - 60 * 60_000);
    const [activeCommand, activeRun, latestAccepted, acceptedByActorLastHour] = await Promise.all([
      PipelineOperationCommandModel.findOne({ active: true }).select({ commandId: 1 }).lean(),
      PipelineRunModel.findOne({ status: { $in: ACTIVE_RUN_STATUSES } }).sort({ startedAt: 1, _id: 1 }).select({ _id: 1 }).lean(),
      PipelineOperationCommandModel.findOne({ acceptedAt: { $lte: now } }).sort({ acceptedAt: -1, commandId: -1 }).select({ acceptedAt: 1 }).lean(),
      PipelineOperationCommandModel.countDocuments({ actorId, acceptedAt: { $gte: oneHourAgo, $lte: now } }),
    ]);
    return {
      activeCommandId: activeCommand ? String((activeCommand as any).commandId) : null,
      activeRunId: activeRun ? String((activeRun as any)._id) : null,
      latestAcceptedAt: latestAccepted ? iso((latestAccepted as any).acceptedAt) : null,
      acceptedByActorLastHour,
    };
  }

  async acceptCommand(input: {
    command: PipelineOperationCommand;
    cooldownSeconds: number;
    rateLimitPerHour: number;
  }): Promise<PipelineOperationAcceptResult> {
    const { command } = input;
    const acceptedAt = new Date(command.acceptedAt);
    const cooldownCutoff = new Date(acceptedAt.getTime() - input.cooldownSeconds * 1000);
    const rateCutoff = new Date(acceptedAt.getTime() - 60 * 60_000);
    try {
      return await withMongoTransaction(async (session) => {
        const existing = await PipelineOperationCommandModel.findOne({
          actorId: command.actorId,
          operation: command.operation,
          idempotencyKey: command.idempotencyKey,
        }).session(session).lean();
        if (existing) {
          return existing.requestHash === command.requestHash
            ? { outcome: "reused", command: commandFromDocument(existing) }
            : { outcome: "idempotency_conflict" };
        }

        if (command.sourceIds.some((id) => !mongoose.isValidObjectId(id))) return { outcome: "sources_invalid" };
        const enabledSourceCount = await SourceModel.countDocuments({
          enabled: true,
          _id: { $in: command.sourceIds },
        }).session(session);
        if (enabledSourceCount !== command.sourceIds.length) return { outcome: "sources_invalid" };

        const activeCommand = await PipelineOperationCommandModel.exists({ active: true }).session(session);
        if (activeCommand) return { outcome: "active_conflict" };
        const activeRun = await PipelineRunModel.exists({ status: { $in: ACTIVE_RUN_STATUSES } }).session(session);
        if (activeRun) return { outcome: "active_conflict" };
        const cooldown = await PipelineOperationCommandModel.exists({
          acceptedAt: { $gt: cooldownCutoff, $lte: acceptedAt },
        }).session(session);
        if (cooldown) return { outcome: "cooldown" };
        const acceptedByActor = await PipelineOperationCommandModel.countDocuments({
          actorId: command.actorId,
          acceptedAt: { $gte: rateCutoff, $lte: acceptedAt },
        }).session(session);
        if (acceptedByActor >= input.rateLimitPerHour) return { outcome: "rate_limited" };

        await PipelineOperationCommandModel.create([commandDocument(command)], { session });
        await createAudit({
          commandId: command.commandId,
          runId: command.runId,
          correlationId: command.correlationId,
          actorId: command.actorId,
          clientId: command.clientId,
          operation: command.operation,
          decision: "accepted",
          reasonCode: "policy_accepted",
          requestHash: command.requestHash,
          occurredAt: acceptedAt,
        }, session);
        const outboxEnvelope = createCanonicalEventEnvelope({
          eventId: command.eventId,
          idempotencyKey: command.commandId,
          topic: PIPELINE_OPERATION_TOPIC,
          key: command.commandId,
          aggregateId: command.commandId,
          correlationId: command.correlationId,
          schemaVersion: 1,
          aggregateVersion: null,
          offset: 1,
          occurredAt: acceptedAt.toISOString(),
          payload: {
            contractVersion: 1,
            commandId: command.commandId,
            operation: command.operation,
            runId: command.runId,
            sourceIds: command.sourceIds,
            originalRunId: command.originalRunId,
            actorId: command.actorId,
            acceptedAt: command.acceptedAt,
          },
        });
        await EventOutboxModel.create([{
          eventId: outboxEnvelope.eventId,
          idempotencyKey: outboxEnvelope.idempotencyKey,
          topic: outboxEnvelope.topic,
          key: outboxEnvelope.key,
          aggregateId: outboxEnvelope.aggregateId,
          correlationId: outboxEnvelope.correlationId,
          schemaVersion: outboxEnvelope.schemaVersion,
          aggregateVersion: outboxEnvelope.aggregateVersion,
          version: outboxEnvelope.version,
          offset: outboxEnvelope.offset,
          occurredAt: acceptedAt,
          publishedAt: acceptedAt,
          payload: outboxEnvelope.payload,
          source: "pipeline-operations",
          maxAttempts: env.EVENT_OUTBOX_MAX_ATTEMPTS,
          nextAttemptAt: acceptedAt,
        }], { session });
        return { outcome: "accepted", command };
      });
    } catch (error) {
      if (!duplicateKey(error)) throw error;
      const existing = await PipelineOperationCommandModel.findOne({
        actorId: command.actorId,
        operation: command.operation,
        idempotencyKey: command.idempotencyKey,
      }).lean();
      if (existing) {
        return existing.requestHash === command.requestHash
          ? { outcome: "reused", command: commandFromDocument(existing) }
          : { outcome: "idempotency_conflict" };
      }
      if (await PipelineOperationCommandModel.exists({ active: true })) return { outcome: "active_conflict" };
      throw error;
    }
  }

  async findCommand(commandId: string): Promise<PipelineOperationCommand | null> {
    const row = await PipelineOperationCommandModel.findOne({ commandId }).lean();
    return row ? commandFromDocument(row) : null;
  }

  async findIdempotentCommand(input: { actorId: string; operation: string; idempotencyKey: string }): Promise<PipelineOperationCommand | null> {
    const row = await PipelineOperationCommandModel.findOne(input).lean();
    return row ? commandFromDocument(row) : null;
  }

  async deliveryStatus(eventId: string): Promise<"pending" | "processing" | "dispatched" | "failed" | "dead" | "missing"> {
    const row = await EventOutboxModel.findOne({ eventId }).select({ status: 1 }).lean();
    return row ? (row as any).status : "missing";
  }

  async recordRejectedDecision(input: {
    actorId: string;
    clientId: string;
    operation: string;
    reasonCode: string;
    occurredAt: string;
  }): Promise<void> {
    await createAudit({
      commandId: null,
      actorId: input.actorId,
      clientId: input.clientId,
      operation: input.operation,
      decision: "rejected",
      reasonCode: input.reasonCode,
      requestHash: null,
      occurredAt: new Date(input.occurredAt),
    });
  }

  async recoverStaleClaims(input: { now: string; claimTtlMs: number }): Promise<number> {
    const now = new Date(input.now);
    const cutoff = new Date(now.getTime() - input.claimTtlMs);
    const stale = await PipelineOperationCommandModel.find({
      status: "dispatching",
      active: true,
      claimedAt: { $lte: cutoff },
    }).select({ commandId: 1, runId: 1 }).sort({ claimedAt: 1, commandId: 1 }).limit(20).lean();
    let recovered = 0;
    for (const item of stale) {
      const run = await PipelineRunModel.findById(item.runId).select({ traceId: 1 }).lean();
      const runExists = Boolean(run);
      const updated = await withMongoTransaction(async (session) => {
        const status = runExists ? "running" : "accepted";
        const result = await PipelineOperationCommandModel.updateOne(
          { commandId: item.commandId, status: "dispatching", active: true, claimedAt: { $lte: cutoff } },
          { $set: {
            status,
            claimedBy: null,
            claimedAt: null,
            nextDispatchAt: now,
            failureCode: runExists ? null : "pipeline_stale_claim_requeued",
          } },
          { session },
        );
        if (result.modifiedCount !== 1) return false;
        const command = await PipelineOperationCommandModel.findOne({ commandId: item.commandId }).session(session).lean();
        if (!command) return false;
        await createAudit({
          commandId: String(command.commandId),
          runId: String(command.runId),
          correlationId: String(command.correlationId),
          traceId: (run as any)?.traceId == null ? null : String((run as any).traceId),
          actorId: String(command.actorId),
          clientId: String(command.clientId),
          operation: String(command.operation),
          decision: runExists ? "run_started" : "failed",
          reasonCode: runExists ? "stale_claim_run_reconciled" : "stale_claim_requeued",
          requestHash: String(command.requestHash),
          occurredAt: now,
        }, session);
        return true;
      });
      if (updated) recovered += 1;
    }
    return recovered;
  }

  async reconcileRuns(nowRaw: string): Promise<number> {
    const now = new Date(nowRaw);
    const active = await PipelineOperationCommandModel.find({
      active: true,
      status: { $in: ["accepted", "dispatching", "running"] },
    }).select({ commandId: 1, runId: 1, eventId: 1 }).sort({ acceptedAt: 1, commandId: 1 }).limit(20).lean();
    let reconciled = 0;
    for (const item of active) {
      const run = await PipelineRunModel.findById(item.runId).select({ status: 1, traceId: 1, "summary.failure.code": 1 }).lean();
      if (!run) {
        const delivery = await EventOutboxModel.findOne({ eventId: item.eventId }).select({ status: 1 }).lean();
        if ((delivery as any)?.status !== "dead") continue;
      }
      const runStatus = run ? String((run as any).status) : "failed";
      const nextStatus = runStatus === "running"
        ? "running"
        : runStatus === "success"
          ? "completed"
          : runStatus === "partial"
            ? "partial"
            : "failed";
      const terminal = nextStatus !== "running";
      const explicitFailureCode = runStatus === "failed" ? (run as any)?.summary?.failure?.code : null;
      const reasonCode = run
        ? (explicitFailureCode ? String(explicitFailureCode) : `pipeline_run_${runStatus}`)
        : "pipeline_outbox_dead";
      const changed = await withMongoTransaction(async (session) => {
        const command = await PipelineOperationCommandModel.findOne({
          commandId: item.commandId,
          active: true,
          status: { $ne: nextStatus },
        }).session(session).lean();
        if (!command) return false;
        const result = await PipelineOperationCommandModel.updateOne(
          { commandId: item.commandId, active: true, status: command.status },
          { $set: {
            status: nextStatus,
            active: !terminal,
            claimedBy: null,
            claimedAt: null,
            failureCode: nextStatus === "failed" ? reasonCode : null,
          } },
          { session },
        );
        if (result.modifiedCount !== 1) return false;
        await createAudit({
          commandId: String(command.commandId),
          runId: String(command.runId),
          correlationId: String(command.correlationId),
          traceId: (run as any)?.traceId == null ? null : String((run as any).traceId),
          actorId: String(command.actorId),
          clientId: String(command.clientId),
          operation: String(command.operation),
          decision: terminal ? (nextStatus === "failed" ? "failed" : "completed") : "run_started",
          reasonCode,
          requestHash: String(command.requestHash),
          occurredAt: now,
        }, session);
        return true;
      });
      if (changed) reconciled += 1;
    }
    return reconciled;
  }

  async claimNext(input: { consumerId: string; now: string }): Promise<PipelineOperationCommand | null> {
    const now = new Date(input.now);
    return withMongoTransaction(async (session) => {
      const candidate = await PipelineOperationCommandModel.findOne({
        status: "accepted",
        active: true,
        nextDispatchAt: { $lte: now },
      }).sort({ nextDispatchAt: 1, acceptedAt: 1, commandId: 1 }).session(session).lean();
      if (!candidate) return null;
      const delivery = await EventOutboxModel.findOne({ eventId: candidate.eventId, status: "dispatched" })
        .session(session)
        .select({ eventId: 1 })
        .lean();
      if (!delivery) return null;
      const candidateSourceIds: string[] = Array.isArray(candidate.sourceIds)
        ? candidate.sourceIds.map((id: unknown) => String(id))
        : [];
      const enabledSourceCount = candidateSourceIds.some((id) => !mongoose.isValidObjectId(id))
        ? 0
        : await SourceModel.countDocuments({ enabled: true, _id: { $in: candidateSourceIds } }).session(session);
      if (candidateSourceIds.length === 0 || enabledSourceCount !== candidateSourceIds.length) {
        const rejected = await PipelineOperationCommandModel.findOneAndUpdate(
          { commandId: candidate.commandId, status: "accepted", active: true },
          { $set: { status: "failed", active: false, failureCode: "pipeline_sources_unavailable", claimedBy: null, claimedAt: null } },
          { returnDocument: "after", session },
        ).lean();
        if (rejected) {
          await createAudit({
            commandId: String(rejected.commandId),
            runId: String(rejected.runId),
            correlationId: String(rejected.correlationId),
            actorId: String(rejected.actorId),
            clientId: String(rejected.clientId),
            operation: String(rejected.operation),
            decision: "failed",
            reasonCode: "pipeline_sources_unavailable",
            requestHash: String(rejected.requestHash),
            occurredAt: now,
          }, session);
        }
        return null;
      }
      const claimed = await PipelineOperationCommandModel.findOneAndUpdate(
        { commandId: candidate.commandId, status: "accepted", active: true, nextDispatchAt: { $lte: now } },
        { $set: { status: "dispatching", claimedBy: input.consumerId, claimedAt: now }, $inc: { dispatchAttempts: 1 } },
        { returnDocument: "after", session },
      ).lean();
      if (!claimed) return null;
      await createAudit({
        commandId: String(claimed.commandId),
        runId: String(claimed.runId),
        correlationId: String(claimed.correlationId),
        actorId: String(claimed.actorId),
        clientId: String(claimed.clientId),
        operation: String(claimed.operation),
        decision: "dispatch_started",
        reasonCode: "outbox_dispatched",
        requestHash: String(claimed.requestHash),
        occurredAt: now,
      }, session);
      return commandFromDocument(claimed);
    });
  }

  async markRunning(input: { commandId: string; consumerId: string; occurredAt: string }): Promise<void> {
    const occurredAt = new Date(input.occurredAt);
    await withMongoTransaction(async (session) => {
      const command = await PipelineOperationCommandModel.findOne({
        commandId: input.commandId,
        status: "dispatching",
        claimedBy: input.consumerId,
        active: true,
      }).session(session).lean();
      if (!command) return;
      const run = await PipelineRunModel.findById(command.runId).session(session).select({ traceId: 1 }).lean();
      const result = await PipelineOperationCommandModel.updateOne(
        { commandId: input.commandId, status: "dispatching", claimedBy: input.consumerId, active: true },
        { $set: { status: "running", claimedBy: null, claimedAt: null, failureCode: null } },
        { session },
      );
      if (result.modifiedCount !== 1) return;
      await createAudit({
        commandId: String(command.commandId),
        runId: String(command.runId),
        correlationId: String(command.correlationId),
        traceId: (run as any)?.traceId == null ? null : String((run as any).traceId),
        actorId: String(command.actorId),
        clientId: String(command.clientId),
        operation: String(command.operation),
        decision: "run_started",
        reasonCode: "pipeline_run_persisted",
        requestHash: String(command.requestHash),
        occurredAt,
      }, session);
    });
  }

  async markDispatchFailed(input: {
    commandId: string;
    consumerId: string;
    occurredAt: string;
    retryAt: string;
    terminal: boolean;
    failureCode: string;
  }): Promise<void> {
    const occurredAt = new Date(input.occurredAt);
    await withMongoTransaction(async (session) => {
      const command = await PipelineOperationCommandModel.findOne({
        commandId: input.commandId,
        status: "dispatching",
        claimedBy: input.consumerId,
        active: true,
      }).session(session).lean();
      if (!command) return;
      const result = await PipelineOperationCommandModel.updateOne(
        { commandId: input.commandId, status: "dispatching", claimedBy: input.consumerId, active: true },
        { $set: {
          status: input.terminal ? "failed" : "accepted",
          active: !input.terminal,
          claimedBy: null,
          claimedAt: null,
          nextDispatchAt: new Date(input.retryAt),
          failureCode: input.failureCode,
        } },
        { session },
      );
      if (result.modifiedCount !== 1) return;
      await createAudit({
        commandId: String(command.commandId),
        runId: String(command.runId),
        correlationId: String(command.correlationId),
        actorId: String(command.actorId),
        clientId: String(command.clientId),
        operation: String(command.operation),
        decision: "failed",
        reasonCode: input.failureCode,
        requestHash: String(command.requestHash),
        occurredAt,
      }, session);
    });
  }
}
