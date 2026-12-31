import crypto from "node:crypto";
import type { ClientSession } from "mongoose";
import {
  EventConsumerError,
  type EventConsumerAuditEntry,
  type EventConsumerInboxPort,
  type EventInboxAuditFilter,
  type EventInboxClaimInput,
  type EventInboxClaimResult,
  type EventInboxCommitInput,
  type EventInboxDuplicateInput,
  type EventInboxFailInput,
} from "../../services/eventing/consumerInbox.js";
import { withMongoTransaction } from "./connection.js";
import { EventConsumerAuditModel, EventConsumerInboxModel } from "./models.js";

type LeanResult<T> = {
  session?: (session: ClientSession) => LeanResult<T>;
  lean: () => Promise<T | null>;
};

export interface EventConsumerInboxModelPort {
  create(docs: Array<Record<string, unknown>>, options?: { session?: ClientSession }): Promise<unknown>;
  findOne(filter: Record<string, unknown>): LeanResult<Record<string, unknown>>;
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): LeanResult<Record<string, unknown>>;
}

export interface EventConsumerAuditModelPort {
  create(docs: Array<Record<string, unknown>>, options?: { session?: ClientSession }): Promise<unknown>;
  find(filter: Record<string, unknown>): {
    sort: (order: Record<string, 1 | -1>) => {
      limit: (value: number) => {
        lean: () => Promise<Array<Record<string, unknown>>>;
      };
    };
  };
}

export interface MongoEventConsumerInboxAdapterDeps {
  inboxModel?: EventConsumerInboxModelPort;
  auditModel?: EventConsumerAuditModelPort;
  runInTransaction?: <T>(work: (session: ClientSession) => Promise<T>) => Promise<T>;
}

function isDuplicateKeyError(error: unknown): boolean {
  return Number((error as { code?: number })?.code) === 11000;
}

function isoString(raw: unknown): string {
  if (!raw) return "";
  const date = raw instanceof Date ? raw : new Date(String(raw));
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function toAuditEntry(row: Record<string, unknown>): EventConsumerAuditEntry {
  return {
    auditId: String(row.auditId),
    consumerGroup: String(row.consumerGroup),
    consumerId: String(row.consumerId),
    eventId: String(row.eventId),
    idempotencyKey: String(row.idempotencyKey),
    topic: String(row.topic),
    aggregateId: String(row.aggregateId),
    correlationId: String(row.correlationId),
    decision: row.decision as EventConsumerAuditEntry["decision"],
    effectId: row.effectId == null ? null : String(row.effectId),
    partition: row.partition == null ? null : Number(row.partition),
    offset: row.offset == null ? null : String(row.offset),
    reasonCode: String(row.reasonCode),
    occurredAt: isoString(row.occurredAt),
  };
}

function withOptionalSession<T>(query: LeanResult<T>, session?: ClientSession): Promise<T | null> {
  if (session && typeof query.session === "function") {
    return query.session(session).lean();
  }
  return query.lean();
}

/**
 * MongoDB-backed durable consumer inbox and immutable consumer audit trail.
 * Enforces unique (consumerGroup, idempotencyKey) claims and commits business
 * effects together with inbox completion inside a single MongoDB transaction.
 */
export class MongoEventConsumerInboxAdapter implements EventConsumerInboxPort {
  private readonly inboxModel: EventConsumerInboxModelPort;
  private readonly auditModel: EventConsumerAuditModelPort;
  private readonly runInTransaction: <T>(work: (session: ClientSession) => Promise<T>) => Promise<T>;

  constructor(deps: MongoEventConsumerInboxAdapterDeps = {}) {
    this.inboxModel = deps.inboxModel ?? (EventConsumerInboxModel as unknown as EventConsumerInboxModelPort);
    this.auditModel = deps.auditModel ?? (EventConsumerAuditModel as unknown as EventConsumerAuditModelPort);
    this.runInTransaction = deps.runInTransaction ?? withMongoTransaction;
  }

  async claim(input: EventInboxClaimInput): Promise<EventInboxClaimResult> {
    const now = new Date(input.nowIso);
    const staleCutoff = new Date(now.getTime() - input.leaseTtlMs);
    const claimId = `claim_${crypto.randomUUID()}`;

    try {
      await this.inboxModel.create([
        {
          consumerGroup: input.consumerGroup,
          idempotencyKey: input.idempotencyKey,
          eventId: input.eventId,
          topic: input.topic,
          aggregateId: input.aggregateId,
          correlationId: input.correlationId,
          status: "processing",
          claimId,
          claimedBy: input.consumerId,
          claimedAt: now,
          completedAt: null,
          effectId: null,
          effectResult: null,
          deliveryAttempts: 1,
          duplicateCount: 0,
          lastError: null,
        },
      ]);
      return {
        status: "claimed",
        claimId,
        recoveredFromStaleLease: false,
        deliveryAttempt: 1,
      };
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
    }

    return this.runInTransaction(async (session) => {
      const existing = await withOptionalSession(
        this.inboxModel.findOne({
          consumerGroup: input.consumerGroup,
          idempotencyKey: input.idempotencyKey,
        }),
        session,
      );

      if (!existing) {
        throw new EventConsumerError("inbox_conflict", "Concurrent inbox record disappeared during claim.");
      }

      if (existing.status === "completed") {
        return {
          status: "already_completed",
          effectId: String(existing.effectId || existing.eventId),
          result: structuredClone((existing.effectResult as Record<string, unknown>) || {}),
          completedAt: isoString(existing.completedAt) || input.nowIso,
          originalConsumerId: String(existing.claimedBy || ""),
          duplicateCount: Number(existing.duplicateCount || 0),
        };
      }

      const wasProcessing = existing.status === "processing";
      const reclaimed = await withOptionalSession(
        this.inboxModel.findOneAndUpdate(
          {
            consumerGroup: input.consumerGroup,
            idempotencyKey: input.idempotencyKey,
            $or: [
              { status: "failed" },
              { status: "processing", claimedAt: { $lte: staleCutoff } },
            ],
          },
          {
            $set: {
              status: "processing",
              claimId,
              claimedBy: input.consumerId,
              claimedAt: now,
              lastError: null,
            },
            $inc: { deliveryAttempts: 1 },
          },
          { returnDocument: "after", session },
        ),
        session,
      );

      if (!reclaimed) {
        return {
          status: "in_flight",
          claimedBy: String(existing.claimedBy || "unknown"),
          claimedAt: isoString(existing.claimedAt) || input.nowIso,
        };
      }

      return {
        status: "claimed",
        claimId,
        recoveredFromStaleLease: wasProcessing,
        deliveryAttempt: Number(reclaimed.deliveryAttempts || 1),
      };
    });
  }

  async commitEffectAndComplete(input: EventInboxCommitInput): Promise<{
    effectId: string;
    result: Record<string, unknown>;
    auditId: string;
  }> {
    const completedAt = new Date(input.completedAt);
    const auditId = `consumer_audit_${crypto.randomUUID()}`;

    return this.runInTransaction(async (session) => {
      const activeClaim = await withOptionalSession(
        this.inboxModel.findOne({
          consumerGroup: input.consumerGroup,
          idempotencyKey: input.idempotencyKey,
          claimId: input.claimId,
          status: "processing",
        }),
        session,
      );
      if (!activeClaim) {
        throw new EventConsumerError("inbox_conflict", "Inbox claim is no longer active.");
      }

      const effect = await input.applyEffect(session);

      const updated = await withOptionalSession(
        this.inboxModel.findOneAndUpdate(
          {
            consumerGroup: input.consumerGroup,
            idempotencyKey: input.idempotencyKey,
            claimId: input.claimId,
            status: "processing",
          },
          {
            $set: {
              status: "completed",
              completedAt,
              effectId: effect.effectId,
              effectResult: structuredClone(effect.result),
              lastError: null,
            },
          },
          { returnDocument: "after", session },
        ),
        session,
      );
      if (!updated) {
        throw new EventConsumerError("inbox_conflict", "Inbox claim lost ownership before completion.");
      }

      await this.auditModel.create(
        [
          {
            auditId,
            consumerGroup: input.consumerGroup,
            consumerId: input.consumerId,
            eventId: input.eventId,
            idempotencyKey: input.idempotencyKey,
            topic: input.topic,
            aggregateId: input.aggregateId,
            correlationId: input.correlationId,
            decision: input.recoveredFromStaleLease ? "stale_lease_recovered" : "applied",
            effectId: effect.effectId,
            partition: input.partition,
            offset: input.offset,
            reasonCode: input.recoveredFromStaleLease ? "stale_lease_effect_applied" : "effect_applied",
            occurredAt: completedAt,
          },
        ],
        { session },
      );

      return {
        effectId: effect.effectId,
        result: structuredClone(effect.result),
        auditId,
      };
    });
  }

  async recordDuplicate(input: EventInboxDuplicateInput): Promise<{
    auditId: string;
    duplicateCount: number;
  }> {
    const occurredAt = new Date(input.occurredAt);
    const auditId = `consumer_audit_${crypto.randomUUID()}`;

    return this.runInTransaction(async (session) => {
      const updated = await withOptionalSession(
        this.inboxModel.findOneAndUpdate(
          {
            consumerGroup: input.consumerGroup,
            idempotencyKey: input.idempotencyKey,
          },
          { $inc: { duplicateCount: 1 } },
          { returnDocument: "after", session },
        ),
        session,
      );
      const duplicateCount = Number(updated?.duplicateCount || 1);
      const effectId = updated?.effectId == null ? null : String(updated.effectId);

      await this.auditModel.create(
        [
          {
            auditId,
            consumerGroup: input.consumerGroup,
            consumerId: input.consumerId,
            eventId: input.eventId,
            idempotencyKey: input.idempotencyKey,
            topic: input.topic,
            aggregateId: input.aggregateId,
            correlationId: input.correlationId,
            decision: input.decision,
            effectId,
            partition: input.partition,
            offset: input.offset,
            reasonCode: input.reasonCode,
            occurredAt,
          },
        ],
        { session },
      );

      return { auditId, duplicateCount };
    });
  }

  async markFailed(input: EventInboxFailInput): Promise<{ auditId: string }> {
    const failedAt = new Date(input.failedAt);
    const auditId = `consumer_audit_${crypto.randomUUID()}`;

    await this.runInTransaction(async (session) => {
      await withOptionalSession(
        this.inboxModel.findOneAndUpdate(
          {
            consumerGroup: input.consumerGroup,
            idempotencyKey: input.idempotencyKey,
            claimId: input.claimId,
            status: "processing",
          },
          {
            $set: {
              status: "failed",
              lastError: `${input.errorCode}: ${input.errorMessage}`.slice(0, 500),
            },
          },
          { returnDocument: "after", session },
        ),
        session,
      );

      await this.auditModel.create(
        [
          {
            auditId,
            consumerGroup: input.consumerGroup,
            consumerId: input.consumerId,
            eventId: input.eventId,
            idempotencyKey: input.idempotencyKey,
            topic: input.topic,
            aggregateId: input.aggregateId,
            correlationId: input.correlationId,
            decision: "failed",
            effectId: null,
            partition: input.partition,
            offset: input.offset,
            reasonCode: input.errorCode,
            occurredAt: failedAt,
          },
        ],
        { session },
      );
    });

    return { auditId };
  }

  async listAudit(filter?: EventInboxAuditFilter): Promise<EventConsumerAuditEntry[]> {
    const query: Record<string, unknown> = {};
    if (filter?.consumerGroup) query.consumerGroup = filter.consumerGroup;
    if (filter?.idempotencyKey) query.idempotencyKey = filter.idempotencyKey;
    if (filter?.correlationId) query.correlationId = filter.correlationId;
    const limit = filter?.limit && filter.limit > 0 ? Math.min(1000, Math.floor(filter.limit)) : 200;
    const rows = await this.auditModel
      .find(query)
      .sort({ occurredAt: 1, auditId: 1 })
      .limit(limit)
      .lean();
    return rows.map(toAuditEntry);
  }
}
