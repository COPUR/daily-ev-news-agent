import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "../../config/env.js";
import { formatError } from "../../utils/errors.js";
import { logger } from "../../utils/logger.js";
import type { CanonicalEventEnvelope } from "./envelope.js";
import {
  assertEventingGuardrails,
  closeAllEventBrokerPublishers,
  getEventBrokerPublisherForTopic,
  type EventBrokerPublisher,
  type EventBrokerProvider,
} from "./broker.js";

export type EventOutboxStatus = "pending" | "processing" | "dispatched" | "failed" | "dead";

export type EventOutboxItem<TPayload = unknown> = CanonicalEventEnvelope<TPayload, string> & {
  source: string | null;
  attempts: number;
  maxAttempts: number;
  status: EventOutboxStatus;
  nextAttemptAt: string;
  claimedBy: string | null;
  claimedAt: string | null;
  dispatchedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

export type EventDeadLetterStatus = "dead" | "requeued" | "resolved";

export type EventDeadLetterItem<TPayload = unknown> = {
  id: string;
  eventId: string;
  topic: string;
  key: string;
  aggregateId: string;
  correlationId: string;
  version: number;
  payload: TPayload;
  source: string | null;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  firstDeadAt: string;
  lastDeadAt: string;
  deadCount: number;
  replayCount: number;
  lastReplayAt: string | null;
  status: EventDeadLetterStatus;
  createdAt: string;
  updatedAt: string;
};

export type EventDeadLetterReplayOutcome = "requeued" | "not_found" | "not_dead" | "already_queued";

export type EventDeadLetterReplayAuditItem = {
  id: string;
  eventId: string;
  requestedAt: string;
  requestedBy: string;
  reason: string | null;
  outcome: EventDeadLetterReplayOutcome;
  previousStatus: EventOutboxStatus | null;
  nextStatus: EventOutboxStatus | null;
  attemptsBefore: number | null;
  attemptsAfter: number | null;
  errorSnapshot: string | null;
};

type EventOutboxDispatchRunCollectionItem = {
  id: string;
  consumerId: string;
  provider: EventBrokerProvider | "mixed";
  startedAt: string;
  finishedAt: string;
  claimed: number;
  dispatched: number;
  failed: number;
  dead: number;
  status: "success" | "partial" | "failed" | "skipped";
  reason: string | null;
};

type EventOutboxConsumerOffsetCollectionItem = {
  id: string;
  consumerId: string;
  topic: string;
  lastEventId: string;
  lastDispatchedAt: string;
  updatedAt: string;
};

type EventingNoSqlDatabase = {
  schemaVersion: 1;
  schemaName: "eventing_engine/v1";
  normalizationModel: "3NF-inspired";
  createdAt: string;
  updatedAt: string;
  collections: {
    outboxEvents: EventOutboxItem<unknown>[];
    deadLetterEvents: EventDeadLetterItem<unknown>[];
    deadLetterReplayAudit: EventDeadLetterReplayAuditItem[];
    dispatchRuns: EventOutboxDispatchRunCollectionItem[];
    consumerOffsets: EventOutboxConsumerOffsetCollectionItem[];
  };
};

export type EventOutboxEnqueueOptions = {
  source?: string | null;
  maxAttempts?: number;
  nextAttemptAt?: string;
};

export type EventOutboxClaimOptions = {
  consumerId?: string;
  limit?: number;
  claimTtlMs?: number;
};

export type EventOutboxStats = {
  total: number;
  pending: number;
  processing: number;
  failed: number;
  dispatched: number;
  dead: number;
  deadLetterOpen: number;
  deadLetterRequeued: number;
  deadLetterResolved: number;
  deadLetterReplayAudit: number;
  due: number;
  dispatchRuns: number;
};

export type EventOutboxMarkFailedOptions = {
  retryDelayMs?: number;
};

export type EventOutboxDispatchResult = {
  claimed: number;
  dispatched: number;
  failed: number;
  dead: number;
  skipped: boolean;
  reason: "ok" | "disabled" | "broker_unavailable";
  provider: EventOutboxDispatchRunCollectionItem["provider"];
};

export type EventDeadLetterListOptions = {
  topic?: string;
  status?: EventDeadLetterStatus | "all";
  limit?: number;
};

export type EventDeadLetterReplayOptions = {
  requestedBy?: string;
  reason?: string;
  resetAttempts?: boolean;
  nextAttemptAt?: string;
};

export type EventDeadLetterReplayResult = {
  eventId: string;
  outcome: EventDeadLetterReplayOutcome;
  previousStatus: EventOutboxStatus | null;
  nextStatus: EventOutboxStatus | null;
  auditId: string;
};

export type EventDeadLetterReplayBatchOptions = {
  topic?: string;
  limit?: number;
  requestedBy?: string;
  reason?: string;
  resetAttempts?: boolean;
};

export type EventDeadLetterReplayBatchResult = {
  requested: number;
  requeued: number;
  skipped: number;
  results: EventDeadLetterReplayResult[];
};

export type EventOutboxDispatcherOptions = {
  enabled?: boolean;
  consumerId?: string;
  batchSize?: number;
  pollIntervalMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  claimTtlMs?: number;
};

function nowIso(): string {
  return new Date().toISOString();
}

function addMs(iso: string, deltaMs: number): string {
  return new Date(new Date(iso).getTime() + deltaMs).toISOString();
}

function normalizeText(raw: unknown): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeStatus(raw: unknown): EventOutboxStatus {
  const value = normalizeText(raw).toLowerCase();
  if (value === "processing") return "processing";
  if (value === "dispatched") return "dispatched";
  if (value === "failed") return "failed";
  if (value === "dead") return "dead";
  return "pending";
}

function normalizeDeadLetterStatus(raw: unknown): EventDeadLetterStatus {
  const value = normalizeText(raw).toLowerCase();
  if (value === "requeued") return "requeued";
  if (value === "resolved") return "resolved";
  return "dead";
}

function normalizeDeadLetterReplayOutcome(raw: unknown): EventDeadLetterReplayOutcome {
  const value = normalizeText(raw).toLowerCase();
  if (value === "requeued") return "requeued";
  if (value === "not_found") return "not_found";
  if (value === "not_dead") return "not_dead";
  if (value === "already_queued") return "already_queued";
  return "not_found";
}

function normalizePositiveInt(raw: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(Math.floor(parsed), max));
}

function normalizeDelayMs(raw: unknown, fallback: number): number {
  return normalizePositiveInt(raw, fallback, 100, 24 * 60 * 60 * 1000);
}

function normalizeMaxAttempts(raw: unknown): number {
  return normalizePositiveInt(raw, env.EVENT_OUTBOX_MAX_ATTEMPTS, 1, 100);
}

function localConsumerId(): string {
  return `${process.env.HOSTNAME || os.hostname()}-${process.pid}`;
}

function normalizeConsumerId(raw: unknown): string {
  return normalizeText(raw) || localConsumerId();
}

function normalizeEventId(raw: unknown): string {
  const value = normalizeText(raw);
  if (!value) {
    throw new Error("eventId is required.");
  }
  return value;
}

function sanitizeError(raw: unknown): string {
  const text = normalizeText(raw);
  if (text.length <= 2000) return text;
  return `${text.slice(0, 2000)}…`;
}

function stableClone<T>(value: T): T {
  try {
    return JSON.parse(JSON.stringify(value ?? null)) as T;
  } catch {
    return null as T;
  }
}

function eventDateForSort(value: EventOutboxItem<unknown>): number {
  return Date.parse(value.nextAttemptAt || value.createdAt || "1970-01-01T00:00:00.000Z") || 0;
}

function deadLetterDateForSort(value: EventDeadLetterItem<unknown>): number {
  return Date.parse(value.lastDeadAt || value.createdAt || "1970-01-01T00:00:00.000Z") || 0;
}

function ensureDirectory(filePath: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function createEmptyDatabase(): EventingNoSqlDatabase {
  const now = nowIso();
  return {
    schemaVersion: 1,
    schemaName: "eventing_engine/v1",
    normalizationModel: "3NF-inspired",
    createdAt: now,
    updatedAt: now,
    collections: {
      outboxEvents: [],
      deadLetterEvents: [],
      deadLetterReplayAudit: [],
      dispatchRuns: [],
      consumerOffsets: [],
    },
  };
}

function normalizeDatabase(raw: unknown): EventingNoSqlDatabase {
  if (!raw || typeof raw !== "object") return createEmptyDatabase();
  const source = raw as Record<string, unknown>;
  const collections = source.collections && typeof source.collections === "object"
    ? (source.collections as Record<string, unknown>)
    : {};
  const now = nowIso();
  return {
    schemaVersion: 1,
    schemaName: "eventing_engine/v1",
    normalizationModel: "3NF-inspired",
    createdAt: normalizeText(source.createdAt) || now,
    updatedAt: normalizeText(source.updatedAt) || now,
    collections: {
      outboxEvents: Array.isArray(collections.outboxEvents)
        ? (collections.outboxEvents as EventOutboxItem<unknown>[]).map((item) => ({
          ...item,
          eventId: normalizeEventId((item as any).eventId || (item as any).id),
          id: normalizeEventId((item as any).eventId || (item as any).id),
          idempotencyKey: normalizeText((item as any).idempotencyKey)
            || normalizeEventId((item as any).eventId || (item as any).id),
          topic: normalizeText((item as any).topic),
          key: normalizeText((item as any).key) || "default",
          aggregateId: normalizeText((item as any).aggregateId) || normalizeText((item as any).key) || "default",
          correlationId: normalizeText((item as any).correlationId)
            || normalizeText((item as any).aggregateId)
            || normalizeText((item as any).key)
            || "default",
          version: normalizePositiveInt((item as any).version, 1, 1, 1_000_000),
          offset: normalizePositiveInt((item as any).offset, 1, 1, Number.MAX_SAFE_INTEGER),
          occurredAt: normalizeText((item as any).occurredAt) || normalizeText((item as any).createdAt) || now,
          publishedAt: normalizeText((item as any).publishedAt) || normalizeText((item as any).occurredAt) || now,
          source: normalizeText((item as any).source) || null,
          attempts: normalizePositiveInt((item as any).attempts, 0, 0, Number.MAX_SAFE_INTEGER),
          maxAttempts: normalizeMaxAttempts((item as any).maxAttempts),
          status: normalizeStatus((item as any).status),
          nextAttemptAt: normalizeText((item as any).nextAttemptAt) || now,
          claimedBy: normalizeText((item as any).claimedBy) || null,
          claimedAt: normalizeText((item as any).claimedAt) || null,
          dispatchedAt: normalizeText((item as any).dispatchedAt) || null,
          lastError: normalizeText((item as any).lastError) || null,
          createdAt: normalizeText((item as any).createdAt) || now,
          updatedAt: normalizeText((item as any).updatedAt) || now,
          payload: stableClone((item as any).payload),
        }))
        : [],
      deadLetterEvents: Array.isArray(collections.deadLetterEvents)
        ? (collections.deadLetterEvents as EventDeadLetterItem<unknown>[]).map((item) => ({
          ...item,
          id: normalizeEventId((item as any).id || (item as any).eventId),
          eventId: normalizeEventId((item as any).eventId || (item as any).id),
          topic: normalizeText((item as any).topic),
          key: normalizeText((item as any).key) || "default",
          aggregateId: normalizeText((item as any).aggregateId) || normalizeText((item as any).key) || "default",
          correlationId: normalizeText((item as any).correlationId)
            || normalizeText((item as any).aggregateId)
            || normalizeText((item as any).key)
            || "default",
          version: normalizePositiveInt((item as any).version, 1, 1, 1_000_000),
          payload: stableClone((item as any).payload),
          source: normalizeText((item as any).source) || null,
          attempts: normalizePositiveInt((item as any).attempts, 0, 0, Number.MAX_SAFE_INTEGER),
          maxAttempts: normalizeMaxAttempts((item as any).maxAttempts),
          lastError: normalizeText((item as any).lastError) || null,
          firstDeadAt: normalizeText((item as any).firstDeadAt) || now,
          lastDeadAt: normalizeText((item as any).lastDeadAt) || now,
          deadCount: normalizePositiveInt((item as any).deadCount, 1, 1, Number.MAX_SAFE_INTEGER),
          replayCount: normalizePositiveInt((item as any).replayCount, 0, 0, Number.MAX_SAFE_INTEGER),
          lastReplayAt: normalizeText((item as any).lastReplayAt) || null,
          status: normalizeDeadLetterStatus((item as any).status),
          createdAt: normalizeText((item as any).createdAt) || now,
          updatedAt: normalizeText((item as any).updatedAt) || now,
        }))
        : [],
      deadLetterReplayAudit: Array.isArray(collections.deadLetterReplayAudit)
        ? (collections.deadLetterReplayAudit as EventDeadLetterReplayAuditItem[]).map((item) => ({
          ...item,
          id: normalizeText(item.id) || `dlq_replay_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
          eventId: normalizeEventId(item.eventId),
          requestedAt: normalizeText(item.requestedAt) || now,
          requestedBy: normalizeText(item.requestedBy) || "manual",
          reason: normalizeText(item.reason) || null,
          outcome: normalizeDeadLetterReplayOutcome(item.outcome),
          previousStatus: normalizeText(item.previousStatus) ? normalizeStatus(item.previousStatus) : null,
          nextStatus: normalizeText(item.nextStatus) ? normalizeStatus(item.nextStatus) : null,
          attemptsBefore: item.attemptsBefore === null || item.attemptsBefore === undefined
            ? null
            : normalizePositiveInt(item.attemptsBefore, 0, 0, Number.MAX_SAFE_INTEGER),
          attemptsAfter: item.attemptsAfter === null || item.attemptsAfter === undefined
            ? null
            : normalizePositiveInt(item.attemptsAfter, 0, 0, Number.MAX_SAFE_INTEGER),
          errorSnapshot: normalizeText(item.errorSnapshot) || null,
        }))
        : [],
      dispatchRuns: Array.isArray(collections.dispatchRuns)
        ? (collections.dispatchRuns as EventOutboxDispatchRunCollectionItem[]).map((item) => ({
          ...item,
          id: normalizeText(item.id) || crypto.randomUUID(),
          consumerId: normalizeConsumerId(item.consumerId),
          provider: (["kafka", "rabbitmq", "mixed"].includes(item.provider) ? item.provider : "kafka") as
            | EventBrokerProvider
            | "mixed",
          startedAt: normalizeText(item.startedAt) || now,
          finishedAt: normalizeText(item.finishedAt) || now,
          claimed: normalizePositiveInt(item.claimed, 0, 0, Number.MAX_SAFE_INTEGER),
          dispatched: normalizePositiveInt(item.dispatched, 0, 0, Number.MAX_SAFE_INTEGER),
          failed: normalizePositiveInt(item.failed, 0, 0, Number.MAX_SAFE_INTEGER),
          dead: normalizePositiveInt(item.dead, 0, 0, Number.MAX_SAFE_INTEGER),
          status: (["success", "partial", "failed", "skipped"].includes(item.status) ? item.status : "failed") as
            | "success"
            | "partial"
            | "failed"
            | "skipped",
          reason: normalizeText(item.reason) || null,
        }))
        : [],
      consumerOffsets: Array.isArray(collections.consumerOffsets)
        ? (collections.consumerOffsets as EventOutboxConsumerOffsetCollectionItem[]).map((item) => ({
          ...item,
          id: normalizeText(item.id) || `${normalizeConsumerId(item.consumerId)}::${normalizeText(item.topic)}`,
          consumerId: normalizeConsumerId(item.consumerId),
          topic: normalizeText(item.topic),
          lastEventId: normalizeText(item.lastEventId),
          lastDispatchedAt: normalizeText(item.lastDispatchedAt) || now,
          updatedAt: normalizeText(item.updatedAt) || now,
        }))
        : [],
    },
  };
}

function retryBackoffMs(attempt: number, baseMs: number, maxMs: number): number {
  const safeAttempt = Math.max(1, Math.min(Math.floor(Number(attempt || 1)), 24));
  const unbounded = baseMs * 2 ** (safeAttempt - 1);
  return Math.max(100, Math.min(unbounded, maxMs));
}

export class EventOutboxRepository {
  private readonly storagePath: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(filePath = env.EVENTING_NOSQL_PATH) {
    this.storagePath = path.resolve(filePath);
  }

  getStoragePath(): string {
    return this.storagePath;
  }

  private ensureFile() {
    ensureDirectory(this.storagePath);
    if (!fs.existsSync(this.storagePath)) {
      fs.writeFileSync(this.storagePath, JSON.stringify(createEmptyDatabase(), null, 2), "utf-8");
    }
  }

  private readDatabase(): EventingNoSqlDatabase {
    this.ensureFile();
    try {
      const raw = fs.readFileSync(this.storagePath, "utf-8");
      return normalizeDatabase(JSON.parse(raw));
    } catch {
      return createEmptyDatabase();
    }
  }

  private writeDatabase(db: EventingNoSqlDatabase) {
    this.ensureFile();
    const payload: EventingNoSqlDatabase = {
      ...db,
      updatedAt: nowIso(),
    };
    fs.writeFileSync(this.storagePath, JSON.stringify(payload, null, 2), "utf-8");
  }

  private async withWriteLock<T>(task: () => Promise<T> | T): Promise<T> {
    const run = async () => task();
    const next = this.writeChain.then(run, run);
    this.writeChain = next.then(() => undefined, () => undefined);
    return next;
  }

  private upsertDeadLetter(
    db: EventingNoSqlDatabase,
    event: EventOutboxItem<unknown>,
    now: string,
  ): EventDeadLetterItem<unknown> {
    const existing = db.collections.deadLetterEvents.find((item) => item.eventId === event.eventId);
    if (existing) {
      existing.topic = event.topic;
      existing.key = event.key;
      existing.aggregateId = event.aggregateId;
      existing.correlationId = event.correlationId;
      existing.version = event.version;
      existing.payload = stableClone(event.payload);
      existing.source = event.source;
      existing.attempts = event.attempts;
      existing.maxAttempts = event.maxAttempts;
      existing.lastError = event.lastError;
      existing.lastDeadAt = now;
      existing.deadCount += 1;
      existing.status = "dead";
      existing.updatedAt = now;
      return existing;
    }

    const created: EventDeadLetterItem<unknown> = {
      id: event.eventId,
      eventId: event.eventId,
      topic: event.topic,
      key: event.key,
      aggregateId: event.aggregateId,
      correlationId: event.correlationId,
      version: event.version,
      payload: stableClone(event.payload),
      source: event.source,
      attempts: event.attempts,
      maxAttempts: event.maxAttempts,
      lastError: event.lastError,
      firstDeadAt: now,
      lastDeadAt: now,
      deadCount: 1,
      replayCount: 0,
      lastReplayAt: null,
      status: "dead",
      createdAt: now,
      updatedAt: now,
    };
    db.collections.deadLetterEvents.push(created);
    return created;
  }

  private recordReplayAudit(
    db: EventingNoSqlDatabase,
    args: {
      eventId: string;
      requestedAt: string;
      requestedBy: string;
      reason: string | null;
      outcome: EventDeadLetterReplayOutcome;
      previousStatus: EventOutboxStatus | null;
      nextStatus: EventOutboxStatus | null;
      attemptsBefore: number | null;
      attemptsAfter: number | null;
      errorSnapshot: string | null;
    },
  ): string {
    const id = `dlq_replay_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
    db.collections.deadLetterReplayAudit.push({
      id,
      eventId: args.eventId,
      requestedAt: args.requestedAt,
      requestedBy: args.requestedBy,
      reason: args.reason,
      outcome: args.outcome,
      previousStatus: args.previousStatus,
      nextStatus: args.nextStatus,
      attemptsBefore: args.attemptsBefore,
      attemptsAfter: args.attemptsAfter,
      errorSnapshot: args.errorSnapshot,
    });
    if (db.collections.deadLetterReplayAudit.length > 20_000) {
      db.collections.deadLetterReplayAudit = db.collections.deadLetterReplayAudit.slice(-20_000);
    }
    return id;
  }

  async enqueue(
    envelope: CanonicalEventEnvelope<unknown, string>,
    options?: EventOutboxEnqueueOptions,
  ): Promise<boolean> {
    return this.withWriteLock(async () => {
      const db = this.readDatabase();
      const now = nowIso();
      const eventId = normalizeEventId(envelope.eventId || envelope.id);
      const idempotencyKey = normalizeText((envelope as any).idempotencyKey) || eventId;
      if (
        db.collections.outboxEvents.some((item) =>
          item.eventId === eventId || (
            normalizeText(item.topic) === normalizeText(envelope.topic)
            && normalizeText(item.idempotencyKey) === idempotencyKey
          ))
      ) {
        return false;
      }
      const key = normalizeText(envelope.key) || "default";
      const aggregateId = normalizeText(envelope.aggregateId) || key;
      const correlationId = normalizeText(envelope.correlationId) || aggregateId;
      const occurredAt = normalizeText(envelope.occurredAt) || now;
      const item: EventOutboxItem<unknown> = {
        eventId,
        id: eventId,
        idempotencyKey,
        topic: normalizeText(envelope.topic),
        key,
        aggregateId,
        correlationId,
        version: normalizePositiveInt(envelope.version, 1, 1, 1_000_000),
        payload: stableClone(envelope.payload),
        offset: normalizePositiveInt(envelope.offset, 1, 1, Number.MAX_SAFE_INTEGER),
        occurredAt,
        publishedAt: normalizeText(envelope.publishedAt) || occurredAt,
        source: normalizeText(options?.source) || null,
        attempts: 0,
        maxAttempts: normalizeMaxAttempts(options?.maxAttempts),
        status: "pending",
        nextAttemptAt: normalizeText(options?.nextAttemptAt) || now,
        claimedBy: null,
        claimedAt: null,
        dispatchedAt: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      };
      db.collections.outboxEvents.push(item);
      this.writeDatabase(db);
      return true;
    });
  }

  async claimBatch(options?: EventOutboxClaimOptions): Promise<EventOutboxItem<unknown>[]> {
    return this.withWriteLock(async () => {
      const db = this.readDatabase();
      const now = nowIso();
      const consumerId = normalizeConsumerId(options?.consumerId);
      const limit = normalizePositiveInt(options?.limit, env.EVENT_OUTBOX_BATCH_SIZE, 1, 500);
      const claimTtlMs = normalizeDelayMs(options?.claimTtlMs, env.EVENT_OUTBOX_CLAIM_TTL_MS);
      const staleCutoff = addMs(now, -claimTtlMs);

      for (const event of db.collections.outboxEvents) {
        if (event.status !== "processing") continue;
        if (!event.claimedAt) continue;
        if (Date.parse(event.claimedAt) > Date.parse(staleCutoff)) continue;
        event.status = "failed";
        event.nextAttemptAt = now;
        event.claimedBy = null;
        event.claimedAt = null;
        event.lastError = event.lastError || "stale_claim_requeued";
        event.updatedAt = now;
      }

      const candidates = db.collections.outboxEvents
        .filter((event) =>
          (event.status === "pending" || event.status === "failed")
          && Date.parse(event.nextAttemptAt || now) <= Date.parse(now))
        .sort((a, b) => {
          const dueDiff = eventDateForSort(a) - eventDateForSort(b);
          if (dueDiff !== 0) return dueDiff;
          const createdDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
          if (createdDiff !== 0) return createdDiff;
          return a.eventId.localeCompare(b.eventId);
        })
        .slice(0, limit);

      for (const event of candidates) {
        event.status = "processing";
        event.attempts += 1;
        event.claimedBy = consumerId;
        event.claimedAt = now;
        event.updatedAt = now;
      }
      this.writeDatabase(db);
      return stableClone(candidates);
    });
  }

  async getByEventId(eventIdRaw: string): Promise<EventOutboxItem<unknown> | null> {
    const db = this.readDatabase();
    const eventId = normalizeEventId(eventIdRaw);
    const found = db.collections.outboxEvents.find((item) => item.eventId === eventId);
    return found ? stableClone(found) : null;
  }

  async markDispatched(eventIdRaw: string): Promise<EventOutboxItem<unknown> | null> {
    return this.withWriteLock(async () => {
      const db = this.readDatabase();
      const eventId = normalizeEventId(eventIdRaw);
      const now = nowIso();
      const found = db.collections.outboxEvents.find((item) => item.eventId === eventId);
      if (!found) return null;
      found.status = "dispatched";
      found.dispatchedAt = now;
      found.claimedAt = null;
      found.claimedBy = null;
      found.updatedAt = now;
      const deadLetter = db.collections.deadLetterEvents.find((item) => item.eventId === eventId);
      if (deadLetter) {
        deadLetter.status = "resolved";
        deadLetter.updatedAt = now;
      }
      this.writeDatabase(db);
      return stableClone(found);
    });
  }

  async markFailed(
    eventIdRaw: string,
    errorRaw: unknown,
    options?: EventOutboxMarkFailedOptions,
  ): Promise<EventOutboxItem<unknown> | null> {
    return this.withWriteLock(async () => {
      const db = this.readDatabase();
      const eventId = normalizeEventId(eventIdRaw);
      const now = nowIso();
      const found = db.collections.outboxEvents.find((item) => item.eventId === eventId);
      if (!found) return null;
      const retryDelayMs = normalizeDelayMs(options?.retryDelayMs, env.EVENT_OUTBOX_RETRY_BASE_MS);
      const status: EventOutboxStatus = found.attempts >= found.maxAttempts ? "dead" : "failed";
      found.status = status;
      found.nextAttemptAt = status === "dead" ? now : addMs(now, retryDelayMs);
      found.lastError = sanitizeError(errorRaw);
      found.claimedAt = null;
      found.claimedBy = null;
      found.updatedAt = now;
      if (status === "dead") {
        this.upsertDeadLetter(db, found, now);
      }
      this.writeDatabase(db);
      return stableClone(found);
    });
  }

  async upsertConsumerOffset(args: {
    consumerId: string;
    topic: string;
    eventId: string;
    dispatchedAt: string;
  }): Promise<void> {
    await this.withWriteLock(async () => {
      const db = this.readDatabase();
      const consumerId = normalizeConsumerId(args.consumerId);
      const topic = normalizeText(args.topic);
      const id = `${consumerId}::${topic}`;
      const now = nowIso();
      const existing = db.collections.consumerOffsets.find((item) => item.id === id);
      if (existing) {
        existing.lastEventId = normalizeEventId(args.eventId);
        existing.lastDispatchedAt = normalizeText(args.dispatchedAt) || now;
        existing.updatedAt = now;
      } else {
        db.collections.consumerOffsets.push({
          id,
          consumerId,
          topic,
          lastEventId: normalizeEventId(args.eventId),
          lastDispatchedAt: normalizeText(args.dispatchedAt) || now,
          updatedAt: now,
        });
      }
      this.writeDatabase(db);
    });
  }

  async recordDispatchRun(item: EventOutboxDispatchRunCollectionItem): Promise<void> {
    await this.withWriteLock(async () => {
      const db = this.readDatabase();
      db.collections.dispatchRuns.push(item);
      if (db.collections.dispatchRuns.length > 5000) {
        db.collections.dispatchRuns = db.collections.dispatchRuns.slice(-5000);
      }
      this.writeDatabase(db);
    });
  }

  async listDeadLetters(options?: EventDeadLetterListOptions): Promise<EventDeadLetterItem<unknown>[]> {
    const db = this.readDatabase();
    const limit = normalizePositiveInt(options?.limit, 100, 1, 10_000);
    const statusFilter = normalizeText(options?.status || "all").toLowerCase();
    const topicFilter = normalizeText(options?.topic);

    const byEventId = new Map<string, EventDeadLetterItem<unknown>>();
    for (const item of db.collections.deadLetterEvents) {
      byEventId.set(item.eventId, item);
    }
    for (const event of db.collections.outboxEvents) {
      if (event.status !== "dead") continue;
      if (byEventId.has(event.eventId)) continue;
      byEventId.set(event.eventId, {
        id: event.eventId,
        eventId: event.eventId,
        topic: event.topic,
        key: event.key,
        aggregateId: event.aggregateId,
        correlationId: event.correlationId,
        version: event.version,
        payload: stableClone(event.payload),
        source: event.source,
        attempts: event.attempts,
        maxAttempts: event.maxAttempts,
        lastError: event.lastError,
        firstDeadAt: event.updatedAt || event.createdAt,
        lastDeadAt: event.updatedAt || event.createdAt,
        deadCount: 1,
        replayCount: 0,
        lastReplayAt: null,
        status: "dead",
        createdAt: event.createdAt,
        updatedAt: event.updatedAt || event.createdAt,
      });
    }

    const items = [...byEventId.values()]
      .filter((item) => {
        if (topicFilter && normalizeText(item.topic) !== topicFilter) return false;
        if (statusFilter !== "all" && normalizeDeadLetterStatus(item.status) !== statusFilter) return false;
        return true;
      })
      .sort((a, b) => {
        const tsDiff = deadLetterDateForSort(b) - deadLetterDateForSort(a);
        if (tsDiff !== 0) return tsDiff;
        return a.eventId.localeCompare(b.eventId);
      })
      .slice(0, limit);
    return stableClone(items);
  }

  async listDeadLetterReplayAudit(options?: {
    eventId?: string;
    limit?: number;
  }): Promise<EventDeadLetterReplayAuditItem[]> {
    const db = this.readDatabase();
    const eventId = normalizeText(options?.eventId);
    const limit = normalizePositiveInt(options?.limit, 200, 1, 20_000);
    const items = db.collections.deadLetterReplayAudit
      .filter((item) => !eventId || item.eventId === eventId)
      .sort((a, b) => {
        const tsDiff = Date.parse(b.requestedAt) - Date.parse(a.requestedAt);
        if (tsDiff !== 0) return tsDiff;
        return b.id.localeCompare(a.id);
      })
      .slice(0, limit);
    return stableClone(items);
  }

  async replayDeadLetter(eventIdRaw: string, options?: EventDeadLetterReplayOptions): Promise<EventDeadLetterReplayResult> {
    return this.withWriteLock(async () => {
      const db = this.readDatabase();
      const now = nowIso();
      const eventId = normalizeEventId(eventIdRaw);
      const requestedBy = normalizeText(options?.requestedBy) || "manual";
      const reason = normalizeText(options?.reason) || null;
      const resetAttempts = options?.resetAttempts !== false;
      const nextAttemptAt = normalizeText(options?.nextAttemptAt) || now;
      const found = db.collections.outboxEvents.find((item) => item.eventId === eventId) || null;

      const previousStatus: EventOutboxStatus | null = found?.status || null;
      let nextStatus: EventOutboxStatus | null = found?.status || null;
      let outcome: EventDeadLetterReplayOutcome = "not_found";
      const attemptsBefore: number | null = found?.attempts ?? null;
      let attemptsAfter: number | null = found?.attempts ?? null;
      const errorSnapshot = found?.lastError || null;

      if (!found) {
        outcome = "not_found";
        nextStatus = null;
      } else if (found.status === "dead") {
        found.status = "pending";
        found.nextAttemptAt = nextAttemptAt;
        found.claimedAt = null;
        found.claimedBy = null;
        found.dispatchedAt = null;
        if (resetAttempts) {
          found.attempts = 0;
        }
        found.updatedAt = now;
        attemptsAfter = found.attempts;
        nextStatus = found.status;
        outcome = "requeued";

        const deadLetter = db.collections.deadLetterEvents.find((item) => item.eventId === eventId)
          || this.upsertDeadLetter(db, found, now);
        deadLetter.replayCount += 1;
        deadLetter.lastReplayAt = now;
        deadLetter.status = "requeued";
        deadLetter.updatedAt = now;
      } else if (found.status === "pending" || found.status === "failed" || found.status === "processing") {
        outcome = "already_queued";
      } else {
        outcome = "not_dead";
      }

      const auditId = this.recordReplayAudit(db, {
        eventId,
        requestedAt: now,
        requestedBy,
        reason,
        outcome,
        previousStatus,
        nextStatus,
        attemptsBefore,
        attemptsAfter,
        errorSnapshot,
      });
      this.writeDatabase(db);
      return { eventId, outcome, previousStatus, nextStatus, auditId };
    });
  }

  async replayDeadLetters(options?: EventDeadLetterReplayBatchOptions): Promise<EventDeadLetterReplayBatchResult> {
    const limit = normalizePositiveInt(options?.limit, 25, 1, 1000);
    const deadLetters = await this.listDeadLetters({
      topic: options?.topic,
      status: "dead",
      limit,
    });
    const results: EventDeadLetterReplayResult[] = [];
    for (const item of deadLetters) {
      results.push(await this.replayDeadLetter(item.eventId, {
        requestedBy: options?.requestedBy,
        reason: options?.reason,
        resetAttempts: options?.resetAttempts,
      }));
    }
    const requeued = results.filter((item) => item.outcome === "requeued").length;
    return {
      requested: deadLetters.length,
      requeued,
      skipped: deadLetters.length - requeued,
      results,
    };
  }

  async getStats(): Promise<EventOutboxStats> {
    const db = this.readDatabase();
    const now = nowIso();
    const counters = {
      pending: 0,
      processing: 0,
      failed: 0,
      dispatched: 0,
      dead: 0,
      due: 0,
    };
    for (const event of db.collections.outboxEvents) {
      counters[event.status] += 1;
      if ((event.status === "pending" || event.status === "failed") && Date.parse(event.nextAttemptAt || now) <= Date.parse(now)) {
        counters.due += 1;
      }
    }
    let deadLetterOpen = 0;
    let deadLetterRequeued = 0;
    let deadLetterResolved = 0;
    for (const item of db.collections.deadLetterEvents) {
      if (item.status === "requeued") {
        deadLetterRequeued += 1;
      } else if (item.status === "resolved") {
        deadLetterResolved += 1;
      } else {
        deadLetterOpen += 1;
      }
    }
    const total = db.collections.outboxEvents.length;
    return {
      total,
      pending: counters.pending,
      processing: counters.processing,
      failed: counters.failed,
      dispatched: counters.dispatched,
      dead: counters.dead,
      deadLetterOpen,
      deadLetterRequeued,
      deadLetterResolved,
      deadLetterReplayAudit: db.collections.deadLetterReplayAudit.length,
      due: counters.due,
      dispatchRuns: db.collections.dispatchRuns.length,
    };
  }

  async deleteByEventIdPrefix(prefixRaw: string): Promise<number> {
    return this.withWriteLock(async () => {
      const db = this.readDatabase();
      const prefix = normalizeText(prefixRaw);
      if (!prefix) return 0;
      const before = db.collections.outboxEvents.length;
      const deadBefore = db.collections.deadLetterEvents.length;
      const auditBefore = db.collections.deadLetterReplayAudit.length;
      db.collections.outboxEvents = db.collections.outboxEvents.filter((item) => !item.eventId.startsWith(prefix));
      db.collections.deadLetterEvents = db.collections.deadLetterEvents.filter((item) => !item.eventId.startsWith(prefix));
      db.collections.deadLetterReplayAudit = db.collections.deadLetterReplayAudit.filter(
        (item) => !item.eventId.startsWith(prefix),
      );
      const deleted = before - db.collections.outboxEvents.length;
      const deletedDead = deadBefore - db.collections.deadLetterEvents.length;
      const deletedAudit = auditBefore - db.collections.deadLetterReplayAudit.length;
      if (deleted > 0) {
        this.writeDatabase(db);
      } else if (deletedDead > 0 || deletedAudit > 0) {
        this.writeDatabase(db);
      }
      return deleted;
    });
  }
}

export class EventOutboxDispatcher {
  private readonly repository: EventOutboxRepository;
  private readonly brokerOverride: EventBrokerPublisher | null;
  private readonly options: Required<EventOutboxDispatcherOptions>;
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private polling = false;
  private readonly connectedProviders = new Set<EventBrokerProvider>();
  private lastRunAt: string | null = null;

  constructor(
    repository?: EventOutboxRepository,
    broker?: EventBrokerPublisher,
    options?: EventOutboxDispatcherOptions,
  ) {
    assertEventingGuardrails();
    this.repository = repository || eventOutboxRepository;
    this.brokerOverride = broker || null;
    this.options = {
      enabled: options?.enabled ?? (env.EVENT_OUTBOX_ENABLED && env.EVENT_OUTBOX_DISPATCHER_ENABLED),
      consumerId: normalizeConsumerId(options?.consumerId),
      batchSize: normalizePositiveInt(options?.batchSize, env.EVENT_OUTBOX_BATCH_SIZE, 1, 500),
      pollIntervalMs: normalizeDelayMs(options?.pollIntervalMs, env.EVENT_OUTBOX_POLL_INTERVAL_MS),
      retryBaseMs: normalizeDelayMs(options?.retryBaseMs, env.EVENT_OUTBOX_RETRY_BASE_MS),
      retryMaxMs: normalizeDelayMs(options?.retryMaxMs, env.EVENT_OUTBOX_RETRY_MAX_MS),
      claimTtlMs: normalizeDelayMs(options?.claimTtlMs, env.EVENT_OUTBOX_CLAIM_TTL_MS),
    };
  }

  getStatus() {
    const defaultProvider: EventBrokerProvider = env.EVENT_BROKER_PROVIDER === "rabbitmq" ? "rabbitmq" : "kafka";
    const brokerProvider = this.brokerOverride?.provider || (
      env.EVENT_BROKER_ROUTING_MODE === "policy" ? "mixed" : defaultProvider
    );
    return {
      started: this.started,
      enabled: this.options.enabled,
      brokerProvider,
      consumerId: this.options.consumerId,
      batchSize: this.options.batchSize,
      pollIntervalMs: this.options.pollIntervalMs,
      lastRunAt: this.lastRunAt,
      connected: this.connectedProviders.size > 0,
    };
  }

  async dispatchOnce(): Promise<EventOutboxDispatchResult> {
    if (!this.options.enabled) {
      return {
        claimed: 0,
        dispatched: 0,
        failed: 0,
        dead: 0,
        skipped: true,
        reason: "disabled",
        provider: this.resolveProviderForRun(new Set<EventBrokerProvider>()),
      };
    }

    const startedAt = nowIso();
    const batch = await this.repository.claimBatch({
      consumerId: this.options.consumerId,
      limit: this.options.batchSize,
      claimTtlMs: this.options.claimTtlMs,
    });
    if (!batch.length) {
      await this.repository.recordDispatchRun({
        id: `dispatch_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
        consumerId: this.options.consumerId,
        provider: this.resolveProviderForRun(new Set<EventBrokerProvider>()),
        startedAt,
        finishedAt: nowIso(),
        claimed: 0,
        dispatched: 0,
        failed: 0,
        dead: 0,
        status: "skipped",
        reason: "empty_batch",
      });
      return {
        claimed: 0,
        dispatched: 0,
        failed: 0,
        dead: 0,
        skipped: false,
        reason: "ok",
        provider: this.resolveProviderForRun(new Set<EventBrokerProvider>()),
      };
    }

    let dispatched = 0;
    let failed = 0;
    let dead = 0;
    let brokerUnavailable = false;
    const providersUsed = new Set<EventBrokerProvider>();

    for (const event of batch) {
      const broker = this.resolveBrokerForTopic(event.topic);
      providersUsed.add(broker.provider);
      const brokerPayload = {
        eventId: event.eventId,
        idempotencyKey: event.idempotencyKey,
        topic: event.topic,
        key: event.key,
        aggregateId: event.aggregateId,
        correlationId: event.correlationId,
        version: event.version,
        occurredAt: event.occurredAt,
        payload: event.payload,
      };
      try {
        await this.ensureBrokerConnected(broker);
        await broker.publisher.publish({
          topic: event.topic,
          key: event.key,
          payload: brokerPayload,
          headers: {
            eventId: event.eventId,
            idempotencyKey: event.idempotencyKey,
            aggregateId: event.aggregateId,
            correlationId: event.correlationId,
            version: String(event.version),
            occurredAt: event.occurredAt,
            source: event.source || "",
          },
        });
        const updated = await this.repository.markDispatched(event.eventId);
        const dispatchedAt = updated?.dispatchedAt || nowIso();
        await this.repository.upsertConsumerOffset({
          consumerId: this.options.consumerId,
          topic: event.topic,
          eventId: event.eventId,
          dispatchedAt,
        });
        dispatched += 1;
      } catch (error) {
        const message = normalizeText(error instanceof Error ? error.message : String(error));
        if (message.toLowerCase().includes("required for")) {
          brokerUnavailable = true;
        }
        const retryDelayMs = retryBackoffMs(event.attempts, this.options.retryBaseMs, this.options.retryMaxMs);
        const updated = await this.repository.markFailed(event.eventId, formatError(error), { retryDelayMs });
        if (updated?.status === "dead") dead += 1;
        else failed += 1;
      }
    }

    const finishedAt = nowIso();
    const status: EventOutboxDispatchRunCollectionItem["status"] = dead > 0 || failed > 0
      ? dispatched > 0
        ? "partial"
        : "failed"
      : "success";
    await this.repository.recordDispatchRun({
      id: `dispatch_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
      consumerId: this.options.consumerId,
      provider: this.resolveProviderForRun(providersUsed),
      startedAt,
      finishedAt,
      claimed: batch.length,
      dispatched,
      failed,
      dead,
      status,
      reason: null,
    });
    const provider = this.resolveProviderForRun(providersUsed);
    return {
      claimed: batch.length,
      dispatched,
      failed,
      dead,
      skipped: false,
      reason: brokerUnavailable && dispatched === 0 ? "broker_unavailable" : "ok",
      provider,
    };
  }

  start() {
    if (this.started) return;
    this.started = true;
    if (!this.options.enabled) {
      logger.info(this.getStatus(), "event_outbox_dispatcher_disabled");
      return;
    }
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, this.options.pollIntervalMs);
    void this.pollOnce();
    logger.info(this.getStatus(), "event_outbox_dispatcher_started");
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    try {
      if (this.brokerOverride) {
        if (this.connectedProviders.has(this.brokerOverride.provider)) {
          await this.brokerOverride.close();
        }
      } else {
        await closeAllEventBrokerPublishers();
      }
    } catch (error) {
      logger.warn({ error: formatError(error) }, "event_outbox_broker_close_failed");
    } finally {
      this.connectedProviders.clear();
    }
    logger.info(this.getStatus(), "event_outbox_dispatcher_stopped");
  }

  private resolveBrokerForTopic(topic: string): {
    provider: EventBrokerProvider;
    publisher: EventBrokerPublisher;
  } {
    if (this.brokerOverride) {
      return {
        provider: this.brokerOverride.provider,
        publisher: this.brokerOverride,
      };
    }
    const resolved = getEventBrokerPublisherForTopic(topic);
    return {
      provider: resolved.decision.selectedProvider,
      publisher: resolved.publisher,
    };
  }

  private resolveProviderForRun(providersUsed: Set<EventBrokerProvider>): EventOutboxDispatchRunCollectionItem["provider"] {
    if (providersUsed.size > 1) return "mixed";
    if (providersUsed.size === 1) {
      return [...providersUsed][0] as EventBrokerProvider;
    }
    if (this.brokerOverride) {
      return this.brokerOverride.provider;
    }
    if (env.EVENT_BROKER_ROUTING_MODE === "policy") {
      return "mixed";
    }
    return env.EVENT_BROKER_PROVIDER === "rabbitmq" ? "rabbitmq" : "kafka";
  }

  private async ensureBrokerConnected(broker: { provider: EventBrokerProvider; publisher: EventBrokerPublisher }): Promise<void> {
    if (this.connectedProviders.has(broker.provider)) return;
    try {
      await broker.publisher.connect();
      this.connectedProviders.add(broker.provider);
    } catch (error) {
      logger.error(
        {
          provider: broker.provider,
          error: formatError(error),
        },
        "event_outbox_broker_connect_failed",
      );
      throw error;
    }
  }

  private async pollOnce() {
    if (this.polling) return;
    this.polling = true;
    try {
      const result = await this.dispatchOnce();
      this.lastRunAt = nowIso();
      if (!result.skipped && (result.claimed > 0 || result.failed > 0 || result.dead > 0)) {
        logger.info(
          {
            ...result,
            brokerProvider: result.provider,
            consumerId: this.options.consumerId,
          },
          "event_outbox_dispatcher_tick",
        );
      }
    } catch (error) {
      logger.error(
        {
          error: formatError(error),
          brokerProvider: this.resolveProviderForRun(new Set<EventBrokerProvider>()),
          consumerId: this.options.consumerId,
        },
        "event_outbox_dispatcher_tick_failed",
      );
    } finally {
      this.polling = false;
    }
  }
}

export const eventOutboxRepository = new EventOutboxRepository();

let singletonDispatcher: EventOutboxDispatcher | null = null;

export function getEventOutboxDispatcher(): EventOutboxDispatcher {
  if (!singletonDispatcher) {
    singletonDispatcher = new EventOutboxDispatcher(eventOutboxRepository, undefined, {
      enabled: env.EVENT_OUTBOX_ENABLED && env.EVENT_OUTBOX_DISPATCHER_ENABLED,
      consumerId: normalizeConsumerId(env.CPO_ENGINE_INSTANCE_ID || ""),
      batchSize: env.EVENT_OUTBOX_BATCH_SIZE,
      pollIntervalMs: env.EVENT_OUTBOX_POLL_INTERVAL_MS,
      retryBaseMs: env.EVENT_OUTBOX_RETRY_BASE_MS,
      retryMaxMs: env.EVENT_OUTBOX_RETRY_MAX_MS,
      claimTtlMs: env.EVENT_OUTBOX_CLAIM_TTL_MS,
    });
  }
  return singletonDispatcher;
}

export function startEventOutboxDispatcher() {
  const dispatcher = getEventOutboxDispatcher();
  dispatcher.start();
  return dispatcher.getStatus();
}

export async function stopEventOutboxDispatcher() {
  if (!singletonDispatcher) return;
  await singletonDispatcher.stop();
}
