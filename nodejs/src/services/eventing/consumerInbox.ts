import crypto from "node:crypto";

export type EventConsumerErrorCode =
  | "invalid_consumer_identity"
  | "invalid_event_envelope"
  | "inbox_conflict"
  | "crash_after_effect_simulated"
  | "effect_execution_failed";

export class EventConsumerError extends Error {
  constructor(
    public readonly code: EventConsumerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "EventConsumerError";
  }
}

export interface EventConsumerEnvelope {
  eventId: string;
  idempotencyKey: string;
  topic: string;
  key: string;
  aggregateId: string;
  correlationId: string;
  version: number;
  occurredAt: string;
  payload: Record<string, unknown>;
}

export type EventConsumerAuditDecision =
  | "applied"
  | "duplicate_ignored"
  | "crash_redelivery_deduplicated"
  | "stale_lease_recovered"
  | "failed"
  | "rejected_invalid";

export interface EventConsumerAuditEntry {
  auditId: string;
  consumerGroup: string;
  consumerId: string;
  eventId: string;
  idempotencyKey: string;
  topic: string;
  aggregateId: string;
  correlationId: string;
  decision: EventConsumerAuditDecision;
  effectId: string | null;
  partition: number | null;
  offset: string | null;
  reasonCode: string;
  occurredAt: string;
}

export interface EventInboxClaimInput {
  consumerGroup: string;
  consumerId: string;
  eventId: string;
  idempotencyKey: string;
  topic: string;
  aggregateId: string;
  correlationId: string;
  leaseTtlMs: number;
  nowIso: string;
}

export type EventInboxClaimResult =
  | {
      status: "claimed";
      claimId: string;
      recoveredFromStaleLease: boolean;
      deliveryAttempt: number;
    }
  | {
      status: "already_completed";
      effectId: string;
      result: Record<string, unknown>;
      completedAt: string;
      originalConsumerId: string;
      duplicateCount: number;
    }
  | {
      status: "in_flight";
      claimedBy: string;
      claimedAt: string;
    };

export interface EventInboxCommitInput {
  consumerGroup: string;
  consumerId: string;
  claimId: string;
  eventId: string;
  idempotencyKey: string;
  topic: string;
  aggregateId: string;
  correlationId: string;
  partition: number | null;
  offset: string | null;
  recoveredFromStaleLease: boolean;
  completedAt: string;
  applyEffect: (txSession?: unknown) => Promise<{
    effectId: string;
    result: Record<string, unknown>;
  }>;
}

export interface EventInboxDuplicateInput {
  consumerGroup: string;
  consumerId: string;
  eventId: string;
  idempotencyKey: string;
  topic: string;
  aggregateId: string;
  correlationId: string;
  partition: number | null;
  offset: string | null;
  decision: "duplicate_ignored" | "crash_redelivery_deduplicated";
  reasonCode: string;
  occurredAt: string;
}

export interface EventInboxFailInput {
  consumerGroup: string;
  consumerId: string;
  claimId: string;
  eventId: string;
  idempotencyKey: string;
  topic: string;
  aggregateId: string;
  correlationId: string;
  partition: number | null;
  offset: string | null;
  errorCode: string;
  errorMessage: string;
  failedAt: string;
}

export interface EventInboxAuditFilter {
  consumerGroup?: string;
  idempotencyKey?: string;
  correlationId?: string;
  limit?: number;
}

export interface EventConsumerInboxPort {
  claim(input: EventInboxClaimInput): Promise<EventInboxClaimResult>;
  commitEffectAndComplete(input: EventInboxCommitInput): Promise<{
    effectId: string;
    result: Record<string, unknown>;
    auditId: string;
  }>;
  recordDuplicate(input: EventInboxDuplicateInput): Promise<{
    auditId: string;
    duplicateCount: number;
  }>;
  markFailed(input: EventInboxFailInput): Promise<{ auditId: string }>;
  listAudit(filter?: EventInboxAuditFilter): Promise<EventConsumerAuditEntry[]>;
}

export interface ConsumeEventInput {
  envelope: unknown;
  partition?: number;
  offset?: string;
  redeliveredAfterCrash?: boolean;
  applyEffect: (
    envelope: EventConsumerEnvelope,
    txSession?: unknown,
  ) => Promise<{ effectId: string; result: Record<string, unknown> }>;
  afterEffectBeforeAck?: (context: {
    effectId: string;
    envelope: EventConsumerEnvelope;
  }) => Promise<void> | void;
  commitOffset?: () => Promise<void> | void;
}

export interface ConsumeEventOutcome {
  status: "applied" | "deduplicated";
  eventId: string;
  idempotencyKey: string;
  effectId: string;
  effectApplied: boolean;
  crashRecovered: boolean;
  staleLeaseRecovered: boolean;
  duplicateCount: number;
  auditId: string;
  result: Record<string, unknown>;
}

export interface IdempotentEventConsumerOptions {
  consumerGroup: string;
  consumerId: string;
  leaseTtlMs?: number;
  now?: () => Date;
}

function normalizedRequiredText(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string") {
    throw new EventConsumerError("invalid_event_envelope", `${fieldName} must be a non-empty string.`);
  }
  const value = raw.replace(/\s+/g, " ").trim();
  if (!value) {
    throw new EventConsumerError("invalid_event_envelope", `${fieldName} must not be blank.`);
  }
  return value;
}

export function validateEventConsumerEnvelope(raw: unknown): EventConsumerEnvelope {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new EventConsumerError("invalid_event_envelope", "Event envelope must be a JSON object.");
  }
  const record = raw as Record<string, unknown>;
  const eventId = normalizedRequiredText(record.eventId, "eventId");
  const idempotencyKey = normalizedRequiredText(record.idempotencyKey, "idempotencyKey");
  const topic = normalizedRequiredText(record.topic, "topic");
  const aggregateId = normalizedRequiredText(record.aggregateId, "aggregateId");
  const correlationId = normalizedRequiredText(record.correlationId, "correlationId");
  const keyRaw = record.key == null ? aggregateId : record.key;
  const key = normalizedRequiredText(keyRaw, "key");

  const version = Number(record.version);
  if (!Number.isInteger(version) || version < 1) {
    throw new EventConsumerError("invalid_event_envelope", "version must be a positive integer.");
  }

  const occurredAtRaw = normalizedRequiredText(record.occurredAt, "occurredAt");
  const parsedDate = new Date(occurredAtRaw);
  if (Number.isNaN(parsedDate.getTime())) {
    throw new EventConsumerError("invalid_event_envelope", "occurredAt must be a valid ISO timestamp.");
  }

  if (!record.payload || typeof record.payload !== "object" || Array.isArray(record.payload)) {
    throw new EventConsumerError("invalid_event_envelope", "payload must be a non-null JSON object.");
  }

  return {
    eventId,
    idempotencyKey,
    topic,
    key,
    aggregateId,
    correlationId,
    version,
    occurredAt: parsedDate.toISOString(),
    payload: structuredClone(record.payload as Record<string, unknown>),
  };
}

type InMemoryInboxRow = {
  consumerGroup: string;
  idempotencyKey: string;
  eventId: string;
  topic: string;
  aggregateId: string;
  correlationId: string;
  status: "processing" | "completed" | "failed";
  claimId: string;
  claimedBy: string;
  claimedAt: string;
  completedAt: string | null;
  effectId: string | null;
  effectResult: Record<string, unknown> | null;
  deliveryAttempts: number;
  duplicateCount: number;
  lastError: string | null;
};

/** Deterministic in-memory inbox backing unit and Gherkin acceptance tests. */
export class InMemoryEventConsumerInbox implements EventConsumerInboxPort {
  private readonly records = new Map<string, InMemoryInboxRow>();
  private readonly audits: EventConsumerAuditEntry[] = [];

  private static keyOf(consumerGroup: string, idempotencyKey: string): string {
    return `${consumerGroup}::${idempotencyKey}`;
  }

  size(): number {
    return this.records.size;
  }

  getRecord(consumerGroup: string, idempotencyKey: string): InMemoryInboxRow | null {
    const row = this.records.get(InMemoryEventConsumerInbox.keyOf(consumerGroup, idempotencyKey));
    return row ? structuredClone(row) : null;
  }

  async seedStaleProcessingClaim(input: {
    consumerGroup: string;
    idempotencyKey: string;
    eventId: string;
    topic: string;
    aggregateId: string;
    correlationId: string;
    claimedBy: string;
    claimedAt: string;
  }): Promise<void> {
    this.records.set(InMemoryEventConsumerInbox.keyOf(input.consumerGroup, input.idempotencyKey), {
      consumerGroup: input.consumerGroup,
      idempotencyKey: input.idempotencyKey,
      eventId: input.eventId,
      topic: input.topic,
      aggregateId: input.aggregateId,
      correlationId: input.correlationId,
      status: "processing",
      claimId: `stale_${crypto.randomUUID()}`,
      claimedBy: input.claimedBy,
      claimedAt: input.claimedAt,
      completedAt: null,
      effectId: null,
      effectResult: null,
      deliveryAttempts: 1,
      duplicateCount: 0,
      lastError: null,
    });
  }

  async claim(input: EventInboxClaimInput): Promise<EventInboxClaimResult> {
    const mapKey = InMemoryEventConsumerInbox.keyOf(input.consumerGroup, input.idempotencyKey);
    const existing = this.records.get(mapKey);
    const nowMs = new Date(input.nowIso).getTime();

    if (existing) {
      if (existing.status === "completed") {
        return {
          status: "already_completed",
          effectId: existing.effectId || existing.eventId,
          result: structuredClone(existing.effectResult || {}),
          completedAt: existing.completedAt || input.nowIso,
          originalConsumerId: existing.claimedBy,
          duplicateCount: existing.duplicateCount,
        };
      }
      if (existing.status === "processing") {
        const claimedMs = new Date(existing.claimedAt).getTime();
        if (nowMs - claimedMs < input.leaseTtlMs) {
          return {
            status: "in_flight",
            claimedBy: existing.claimedBy,
            claimedAt: existing.claimedAt,
          };
        }
      }
      const recoveredFromStaleLease = existing.status === "processing";
      const claimId = `claim_${crypto.randomUUID()}`;
      existing.status = "processing";
      existing.claimId = claimId;
      existing.claimedBy = input.consumerId;
      existing.claimedAt = input.nowIso;
      existing.deliveryAttempts += 1;
      existing.lastError = null;
      return {
        status: "claimed",
        claimId,
        recoveredFromStaleLease,
        deliveryAttempt: existing.deliveryAttempts,
      };
    }

    const claimId = `claim_${crypto.randomUUID()}`;
    this.records.set(mapKey, {
      consumerGroup: input.consumerGroup,
      idempotencyKey: input.idempotencyKey,
      eventId: input.eventId,
      topic: input.topic,
      aggregateId: input.aggregateId,
      correlationId: input.correlationId,
      status: "processing",
      claimId,
      claimedBy: input.consumerId,
      claimedAt: input.nowIso,
      completedAt: null,
      effectId: null,
      effectResult: null,
      deliveryAttempts: 1,
      duplicateCount: 0,
      lastError: null,
    });
    return {
      status: "claimed",
      claimId,
      recoveredFromStaleLease: false,
      deliveryAttempt: 1,
    };
  }

  async commitEffectAndComplete(input: EventInboxCommitInput): Promise<{
    effectId: string;
    result: Record<string, unknown>;
    auditId: string;
  }> {
    const mapKey = InMemoryEventConsumerInbox.keyOf(input.consumerGroup, input.idempotencyKey);
    const existing = this.records.get(mapKey);
    if (!existing || existing.status !== "processing" || existing.claimId !== input.claimId) {
      throw new EventConsumerError("inbox_conflict", "Inbox claim is no longer active.");
    }
    const effect = await input.applyEffect(undefined);
    existing.status = "completed";
    existing.completedAt = input.completedAt;
    existing.effectId = effect.effectId;
    existing.effectResult = structuredClone(effect.result);
    existing.lastError = null;
    const auditId = `consumer_audit_${crypto.randomUUID()}`;
    this.audits.push({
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
      occurredAt: input.completedAt,
    });
    return {
      effectId: effect.effectId,
      result: structuredClone(effect.result),
      auditId,
    };
  }

  async recordDuplicate(input: EventInboxDuplicateInput): Promise<{
    auditId: string;
    duplicateCount: number;
  }> {
    const mapKey = InMemoryEventConsumerInbox.keyOf(input.consumerGroup, input.idempotencyKey);
    const existing = this.records.get(mapKey);
    let duplicateCount = 1;
    if (existing) {
      existing.duplicateCount += 1;
      duplicateCount = existing.duplicateCount;
    }
    const auditId = `consumer_audit_${crypto.randomUUID()}`;
    this.audits.push({
      auditId,
      consumerGroup: input.consumerGroup,
      consumerId: input.consumerId,
      eventId: input.eventId,
      idempotencyKey: input.idempotencyKey,
      topic: input.topic,
      aggregateId: input.aggregateId,
      correlationId: input.correlationId,
      decision: input.decision,
      effectId: existing?.effectId ?? null,
      partition: input.partition,
      offset: input.offset,
      reasonCode: input.reasonCode,
      occurredAt: input.occurredAt,
    });
    return { auditId, duplicateCount };
  }

  async markFailed(input: EventInboxFailInput): Promise<{ auditId: string }> {
    const mapKey = InMemoryEventConsumerInbox.keyOf(input.consumerGroup, input.idempotencyKey);
    const existing = this.records.get(mapKey);
    if (existing && existing.claimId === input.claimId && existing.status === "processing") {
      existing.status = "failed";
      existing.lastError = `${input.errorCode}: ${input.errorMessage}`.slice(0, 500);
    }
    const auditId = `consumer_audit_${crypto.randomUUID()}`;
    this.audits.push({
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
      occurredAt: input.failedAt,
    });
    return { auditId };
  }

  async listAudit(filter?: EventInboxAuditFilter): Promise<EventConsumerAuditEntry[]> {
    const filtered = this.audits.filter((entry) =>
      (!filter?.consumerGroup || entry.consumerGroup === filter.consumerGroup)
      && (!filter?.idempotencyKey || entry.idempotencyKey === filter.idempotencyKey)
      && (!filter?.correlationId || entry.correlationId === filter.correlationId),
    );
    const limit = filter?.limit && filter.limit > 0 ? Math.floor(filter.limit) : filtered.length;
    return filtered.slice(0, limit).map((entry) => structuredClone(entry));
  }
}

export class IdempotentEventConsumer {
  private readonly consumerGroup: string;
  private readonly consumerId: string;
  private readonly leaseTtlMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly inbox: EventConsumerInboxPort,
    options: IdempotentEventConsumerOptions,
  ) {
    const consumerGroup = String(options.consumerGroup || "").replace(/\s+/g, " ").trim();
    const consumerId = String(options.consumerId || "").replace(/\s+/g, " ").trim();
    if (!consumerGroup || !consumerId) {
      throw new EventConsumerError(
        "invalid_consumer_identity",
        "consumerGroup and consumerId are required.",
      );
    }
    this.consumerGroup = consumerGroup;
    this.consumerId = consumerId;
    this.leaseTtlMs = Math.max(1_000, Math.floor(options.leaseTtlMs ?? 60_000));
    this.now = options.now ?? (() => new Date());
  }

  async consume(input: ConsumeEventInput): Promise<ConsumeEventOutcome> {
    const envelope = validateEventConsumerEnvelope(input.envelope);
    const nowIso = this.now().toISOString();
    const partition = input.partition ?? null;
    const offset = input.offset ?? null;

    const claim = await this.inbox.claim({
      consumerGroup: this.consumerGroup,
      consumerId: this.consumerId,
      eventId: envelope.eventId,
      idempotencyKey: envelope.idempotencyKey,
      topic: envelope.topic,
      aggregateId: envelope.aggregateId,
      correlationId: envelope.correlationId,
      leaseTtlMs: this.leaseTtlMs,
      nowIso,
    });

    if (claim.status === "in_flight") {
      throw new EventConsumerError(
        "inbox_conflict",
        `Event '${envelope.idempotencyKey}' is already in flight by '${claim.claimedBy}'.`,
      );
    }

    if (claim.status === "already_completed") {
      const crashRecovered = Boolean(input.redeliveredAfterCrash);
      const duplicateAudit = await this.inbox.recordDuplicate({
        consumerGroup: this.consumerGroup,
        consumerId: this.consumerId,
        eventId: envelope.eventId,
        idempotencyKey: envelope.idempotencyKey,
        topic: envelope.topic,
        aggregateId: envelope.aggregateId,
        correlationId: envelope.correlationId,
        partition,
        offset,
        decision: crashRecovered ? "crash_redelivery_deduplicated" : "duplicate_ignored",
        reasonCode: crashRecovered ? "redelivered_after_uncommitted_crash" : "already_completed",
        occurredAt: nowIso,
      });
      if (input.commitOffset) {
        await input.commitOffset();
      }
      return {
        status: "deduplicated",
        eventId: envelope.eventId,
        idempotencyKey: envelope.idempotencyKey,
        effectId: claim.effectId,
        effectApplied: false,
        crashRecovered,
        staleLeaseRecovered: false,
        duplicateCount: duplicateAudit.duplicateCount,
        auditId: duplicateAudit.auditId,
        result: claim.result,
      };
    }

    let committed: { effectId: string; result: Record<string, unknown>; auditId: string };
    try {
      committed = await this.inbox.commitEffectAndComplete({
        consumerGroup: this.consumerGroup,
        consumerId: this.consumerId,
        claimId: claim.claimId,
        eventId: envelope.eventId,
        idempotencyKey: envelope.idempotencyKey,
        topic: envelope.topic,
        aggregateId: envelope.aggregateId,
        correlationId: envelope.correlationId,
        partition,
        offset,
        recoveredFromStaleLease: claim.recoveredFromStaleLease,
        completedAt: this.now().toISOString(),
        applyEffect: (txSession) => input.applyEffect(envelope, txSession),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.inbox.markFailed({
        consumerGroup: this.consumerGroup,
        consumerId: this.consumerId,
        claimId: claim.claimId,
        eventId: envelope.eventId,
        idempotencyKey: envelope.idempotencyKey,
        topic: envelope.topic,
        aggregateId: envelope.aggregateId,
        correlationId: envelope.correlationId,
        partition,
        offset,
        errorCode: "effect_execution_failed",
        errorMessage: message,
        failedAt: this.now().toISOString(),
      });
      if (error instanceof EventConsumerError) throw error;
      throw new EventConsumerError("effect_execution_failed", message);
    }

    // Crash-after-effect boundary: durable effect & inbox completion have committed,
    // while broker offset commit has NOT occurred yet.
    if (input.afterEffectBeforeAck) {
      await input.afterEffectBeforeAck({ effectId: committed.effectId, envelope });
    }

    if (input.commitOffset) {
      await input.commitOffset();
    }

    return {
      status: "applied",
      eventId: envelope.eventId,
      idempotencyKey: envelope.idempotencyKey,
      effectId: committed.effectId,
      effectApplied: true,
      crashRecovered: false,
      staleLeaseRecovered: claim.recoveredFromStaleLease,
      duplicateCount: 0,
      auditId: committed.auditId,
      result: committed.result,
    };
  }
}
