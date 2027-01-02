import crypto from "node:crypto";
import os from "node:os";
import { env } from "../../config/env.js";
import { withMongoTransaction } from "../../infrastructure/mongodb/connection.js";
import {
  EventConsumerOffsetModel,
  EventDeadLetterModel,
  EventDispatchRunModel,
  EventOutboxModel,
  EventReplayAuditModel,
} from "../../infrastructure/mongodb/models.js";
import { formatError } from "../../utils/errors.js";
import { logger } from "../../utils/logger.js";
import {
  computeOverlapLegacyVersion,
  EventEnvelopeContractError,
  getEventContract,
  translateLegacyEventEnvelope,
  type CanonicalEventEnvelope,
} from "./contractRegistry.js";
import { serializeEnvelopeForWire } from "./envelope.js";

export type EventEnvelopeLike<TPayload = unknown, TTopic extends string = string> =
  | CanonicalEventEnvelope<TPayload, TTopic>
  | (Omit<CanonicalEventEnvelope<TPayload, TTopic>, "schemaVersion" | "aggregateVersion"> & {
      schemaVersion?: number;
      aggregateVersion?: number | null;
    });
import {
  assertEventingGuardrails,
  closeAllEventBrokerPublishers,
  getEventBrokerPublisherForTopic,
  getRequiredEventBrokerPublishers,
  type EventBrokerProvider,
  type EventBrokerPublisher,
} from "./broker.js";

export type EventOutboxStatus = "pending" | "processing" | "dispatched" | "failed" | "dead";
export type EventDeadLetterStatus = "dead" | "requeued" | "resolved";
export type EventDeadLetterReplayOutcome = "requeued" | "not_found" | "not_dead" | "already_queued";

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

export type EventDeadLetterItem<TPayload = unknown> = {
  id: string;
  eventId: string;
  topic: string;
  key: string;
  aggregateId: string;
  correlationId: string;
  schemaVersion: number;
  aggregateVersion: number | null;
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

export type EventOutboxEnqueueOptions = { source?: string | null; maxAttempts?: number; nextAttemptAt?: string };
export type EventOutboxClaimOptions = { consumerId?: string; limit?: number; claimTtlMs?: number };
export type EventOutboxMarkFailedOptions = { retryDelayMs?: number };
export type EventDeadLetterListOptions = { topic?: string; status?: EventDeadLetterStatus | "all"; limit?: number };
export type EventDeadLetterReplayOptions = { requestedBy?: string; reason?: string; resetAttempts?: boolean; nextAttemptAt?: string };
export type EventDeadLetterReplayBatchOptions = { topic?: string; limit?: number; requestedBy?: string; reason?: string; resetAttempts?: boolean };
export type EventDeadLetterReplayResult = { eventId: string; outcome: EventDeadLetterReplayOutcome; previousStatus: EventOutboxStatus | null; nextStatus: EventOutboxStatus | null; auditId: string };
export type EventDeadLetterReplayBatchResult = { requested: number; requeued: number; skipped: number; results: EventDeadLetterReplayResult[] };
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
export type EventOutboxDispatchResult = { claimed: number; dispatched: number; failed: number; dead: number; skipped: boolean; reason: "ok" | "disabled" | "broker_unavailable"; provider: EventBrokerProvider | "mixed" };
export type EventOutboxDispatcherOptions = {
  enabled?: boolean;
  consumerId?: string;
  batchSize?: number;
  pollIntervalMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  claimTtlMs?: number;
  /** Test/runtime composition seam for the complete configured publisher set. */
  readinessBrokers?: readonly EventBrokerPublisher[];
};

type NormalizedEventOutboxDispatcherOptions = Required<Omit<EventOutboxDispatcherOptions, "readinessBrokers">>;

function nowIso() { return new Date().toISOString(); }
function text(raw: unknown) { return String(raw ?? "").replace(/\s+/g, " ").trim(); }
function boundedInt(raw: unknown, fallback: number, min: number, max: number) {
  const value = Number(raw);
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback;
}
function iso(raw: unknown): string {
  if (!raw) return "";
  const value = raw instanceof Date ? raw : new Date(String(raw));
  return Number.isNaN(value.getTime()) ? "" : value.toISOString();
}
function nullableIso(raw: unknown): string | null { return raw ? iso(raw) || null : null; }
function normalizeConsumerId(raw?: unknown) { return text(raw) || `${os.hostname()}:${process.pid}`; }
function sanitizeError(raw: unknown) { return text(raw instanceof Error ? raw.message : raw).slice(0, 2000) || "unknown_error"; }
function clone<T>(value: T): T { return structuredClone(value); }
function retryBackoffMs(attempt: number, baseMs: number, maxMs: number) { return Math.min(maxMs, Math.max(100, baseMs * 2 ** Math.max(0, Math.min(attempt - 1, 23)))); }

function resolveRowVersions(row: {
  topic?: unknown;
  eventId?: unknown;
  id?: unknown;
  idempotencyKey?: unknown;
  key?: unknown;
  aggregateId?: unknown;
  correlationId?: unknown;
  schemaVersion?: unknown;
  aggregateVersion?: unknown;
  version?: unknown;
  offset?: unknown;
  occurredAt?: unknown;
  publishedAt?: unknown;
  payload?: unknown;
}): { schemaVersion: number; aggregateVersion: number | null; version: number } {
  const topic = text(row.topic);
  const contract = getEventContract(topic);
  if (contract && row.schemaVersion === undefined && row.version !== undefined) {
    const translated = translateLegacyEventEnvelope(
      {
        eventId: text(row.eventId || row.id) || "legacy_outbox_row",
        idempotencyKey: text(row.idempotencyKey || row.eventId || row.id) || "legacy_outbox_row",
        topic,
        key: text(row.key) || "default",
        aggregateId: text(row.aggregateId || row.key) || "default",
        correlationId: text(row.correlationId || row.aggregateId || row.key) || "default",
        version: boundedInt(row.version, 1, 1, Number.MAX_SAFE_INTEGER),
        aggregateVersion: row.aggregateVersion ?? undefined,
        offset: boundedInt(row.offset, 1, 1, Number.MAX_SAFE_INTEGER),
        occurredAt: iso(row.occurredAt) || nowIso(),
        publishedAt: iso(row.publishedAt) || iso(row.occurredAt) || nowIso(),
        payload: row.payload ?? null,
      },
      { mode: "overlap" },
    );
    return {
      schemaVersion: translated.envelope.schemaVersion,
      aggregateVersion: translated.envelope.aggregateVersion,
      version: translated.envelope.version,
    };
  }
  const schemaVersion = row.schemaVersion !== undefined && row.schemaVersion !== null
    ? boundedInt(row.schemaVersion, 1, 1, 1_000_000)
    : (contract?.legacyVersionSemantics === "aggregate_version"
      ? contract.currentSchemaVersion
      : boundedInt(row.version, contract?.currentSchemaVersion ?? 1, 1, 1_000_000));
  const aggregateVersion = row.aggregateVersion !== undefined && row.aggregateVersion !== null
    ? boundedInt(row.aggregateVersion, 1, 1, Number.MAX_SAFE_INTEGER)
    : (contract?.legacyVersionSemantics === "aggregate_version"
      ? boundedInt(row.version, 1, 1, Number.MAX_SAFE_INTEGER)
      : null);
  const version = row.version !== undefined && row.version !== null
    ? boundedInt(row.version, 1, 1, Number.MAX_SAFE_INTEGER)
    : computeOverlapLegacyVersion(contract, schemaVersion, aggregateVersion);
  return { schemaVersion, aggregateVersion, version };
}

function validateEnvelopeVersionsForEnqueue(
  envelope: EventEnvelopeLike<unknown, string>,
  now: Date,
): { schemaVersion: number; aggregateVersion: number | null; version: number } {
  const topic = text(envelope.topic);
  const contract = getEventContract(topic);
  if (!contract) {
    return resolveRowVersions(envelope);
  }
  const eventId = text(envelope.eventId || envelope.id) || "outbox_event";
  if (envelope.schemaVersion === undefined && env.EVENT_ENVELOPE_VERSION_MODE === "strict") {
    throw new EventEnvelopeContractError(
      "LEGACY_VERSION_DEPRECATED",
      `Legacy envelope without explicit schemaVersion is rejected on outbox enqueue in strict mode for topic "${topic}".`,
      { topic, eventId },
    );
  }
  const candidate: Record<string, unknown> = {
    eventId,
    idempotencyKey: text(envelope.idempotencyKey) || eventId,
    topic,
    key: text(envelope.key) || "default",
    aggregateId: text(envelope.aggregateId) || text(envelope.key) || "default",
    correlationId: text(envelope.correlationId) || text(envelope.aggregateId) || eventId,
    offset: envelope.offset ?? 1,
    occurredAt: iso(envelope.occurredAt) || now.toISOString(),
    publishedAt: iso(envelope.publishedAt || envelope.occurredAt) || now.toISOString(),
    payload: envelope.payload ?? null,
  };
  if (envelope.schemaVersion !== undefined) candidate.schemaVersion = envelope.schemaVersion;
  if (envelope.aggregateVersion !== undefined) candidate.aggregateVersion = envelope.aggregateVersion;
  if (envelope.version !== undefined) candidate.version = envelope.version;
  const validated = translateLegacyEventEnvelope(candidate, { mode: "overlap" });
  return {
    schemaVersion: validated.envelope.schemaVersion,
    aggregateVersion: validated.envelope.aggregateVersion,
    version: validated.envelope.version,
  };
}

function eventFromDocument(row: any): EventOutboxItem<unknown> {
  const versions = resolveRowVersions(row);
  return {
    eventId: String(row.eventId),
    id: String(row.eventId),
    idempotencyKey: String(row.idempotencyKey),
    topic: String(row.topic),
    key: String(row.key),
    aggregateId: String(row.aggregateId),
    correlationId: String(row.correlationId),
    schemaVersion: versions.schemaVersion,
    aggregateVersion: versions.aggregateVersion,
    version: versions.version,
    payload: clone(row.payload),
    offset: Number(row.offset),
    occurredAt: iso(row.occurredAt),
    publishedAt: iso(row.publishedAt),
    source: row.source == null ? null : String(row.source),
    attempts: Number(row.attempts || 0),
    maxAttempts: Number(row.maxAttempts),
    status: row.status,
    nextAttemptAt: iso(row.nextAttemptAt),
    claimedBy: row.claimedBy == null ? null : String(row.claimedBy),
    claimedAt: nullableIso(row.claimedAt),
    dispatchedAt: nullableIso(row.dispatchedAt),
    lastError: row.lastError == null ? null : String(row.lastError),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function duplicateKey(error: unknown): boolean { return Number((error as { code?: number })?.code) === 11000; }

export class EventOutboxRepository {
  getStoragePath(): string { return "mongodb:event_outbox"; }

  async enqueue(envelope: EventEnvelopeLike<unknown, string>, options?: EventOutboxEnqueueOptions): Promise<boolean> {
    const now = new Date();
    const eventId = text(envelope.eventId || envelope.id);
    const versions = validateEnvelopeVersionsForEnqueue(envelope, now);
    try {
      await EventOutboxModel.create({
        eventId,
        idempotencyKey: text(envelope.idempotencyKey) || eventId,
        topic: text(envelope.topic),
        key: text(envelope.key) || "default",
        aggregateId: text(envelope.aggregateId) || text(envelope.key) || "default",
        correlationId: text(envelope.correlationId) || text(envelope.aggregateId) || eventId,
        schemaVersion: versions.schemaVersion,
        aggregateVersion: versions.aggregateVersion,
        version: versions.version,
        offset: boundedInt(envelope.offset, 1, 1, Number.MAX_SAFE_INTEGER),
        occurredAt: new Date(envelope.occurredAt || now),
        publishedAt: new Date(envelope.publishedAt || envelope.occurredAt || now),
        payload: clone(envelope.payload),
        source: text(options?.source) || null,
        maxAttempts: boundedInt(options?.maxAttempts, env.EVENT_OUTBOX_MAX_ATTEMPTS, 1, 100),
        nextAttemptAt: new Date(options?.nextAttemptAt || now),
      });
      return true;
    } catch (error) {
      if (duplicateKey(error)) return false;
      throw error;
    }
  }

  async claimBatch(options?: EventOutboxClaimOptions): Promise<EventOutboxItem<unknown>[]> {
    const now = new Date();
    const consumerId = normalizeConsumerId(options?.consumerId);
    const limit = boundedInt(options?.limit, env.EVENT_OUTBOX_BATCH_SIZE, 1, 500);
    const ttl = boundedInt(options?.claimTtlMs, env.EVENT_OUTBOX_CLAIM_TTL_MS, 100, 86_400_000);
    await EventOutboxModel.updateMany(
      { status: "processing", claimedAt: { $lte: new Date(now.getTime() - ttl) } },
      { $set: { status: "failed", nextAttemptAt: now, claimedBy: null, claimedAt: null, lastError: "stale_claim_requeued" } },
    );
    const claimed: EventOutboxItem<unknown>[] = [];
    for (let index = 0; index < limit; index += 1) {
      const row = await EventOutboxModel.findOneAndUpdate(
        { status: { $in: ["pending", "failed"] }, nextAttemptAt: { $lte: now } },
        { $set: { status: "processing", claimedBy: consumerId, claimedAt: now }, $inc: { attempts: 1 } },
        { returnDocument: "after", sort: { nextAttemptAt: 1, createdAt: 1, eventId: 1 } },
      ).lean();
      if (!row) break;
      claimed.push(eventFromDocument(row));
    }
    return claimed;
  }

  async getByEventId(eventIdRaw: string): Promise<EventOutboxItem<unknown> | null> {
    const row = await EventOutboxModel.findOne({ eventId: text(eventIdRaw) }).lean();
    return row ? eventFromDocument(row) : null;
  }

  async markDispatched(eventIdRaw: string): Promise<EventOutboxItem<unknown> | null> {
    const eventId = text(eventIdRaw);
    const now = new Date();
    return withMongoTransaction(async (session) => {
      const row = await EventOutboxModel.findOneAndUpdate(
        { eventId, status: "processing" },
        { $set: { status: "dispatched", dispatchedAt: now, claimedAt: null, claimedBy: null } },
        { returnDocument: "after", session },
      ).lean();
      if (!row) return null;
      await EventDeadLetterModel.updateOne({ eventId }, { $set: { status: "resolved" } }, { session });
      return eventFromDocument(row);
    });
  }

  async markFailed(eventIdRaw: string, errorRaw: unknown, options?: EventOutboxMarkFailedOptions): Promise<EventOutboxItem<unknown> | null> {
    const eventId = text(eventIdRaw);
    const now = new Date();
    return withMongoTransaction(async (session) => {
      const current = await EventOutboxModel.findOne({ eventId, status: "processing" }).session(session).lean();
      if (!current) return null;
      const dead = Number(current.attempts) >= Number(current.maxAttempts);
      const status: EventOutboxStatus = dead ? "dead" : "failed";
      const retryDelay = boundedInt(options?.retryDelayMs, env.EVENT_OUTBOX_RETRY_BASE_MS, 100, 86_400_000);
      const row = await EventOutboxModel.findOneAndUpdate(
        { eventId, status: "processing", attempts: current.attempts },
        { $set: { status, nextAttemptAt: dead ? now : new Date(now.getTime() + retryDelay), lastError: sanitizeError(errorRaw), claimedAt: null, claimedBy: null } },
        { returnDocument: "after", session },
      ).lean();
      if (!row) return null;
      if (dead) {
        await EventDeadLetterModel.updateOne(
          { eventId },
          { $setOnInsert: { id: eventId, eventId, firstDeadAt: now }, $set: { lastDeadAt: now, status: "dead" }, $inc: { deadCount: 1 } },
          { upsert: true, session },
        );
      }
      return eventFromDocument(row);
    });
  }

  async upsertConsumerOffset(args: { consumerId: string; topic: string; eventId: string; dispatchedAt: string }): Promise<void> {
    const consumerId = normalizeConsumerId(args.consumerId);
    const topic = text(args.topic);
    await EventConsumerOffsetModel.updateOne(
      { consumerId, topic },
      { $set: { lastEventId: text(args.eventId), lastDispatchedAt: new Date(args.dispatchedAt) }, $setOnInsert: { id: `${consumerId}::${topic}` } },
      { upsert: true },
    );
  }

  async recordDispatchRun(item: EventOutboxDispatchRunCollectionItem): Promise<void> { await EventDispatchRunModel.create(item); }

  async listDeadLetters(options?: EventDeadLetterListOptions): Promise<EventDeadLetterItem<unknown>[]> {
    const limit = boundedInt(options?.limit, 100, 1, 10_000);
    const match: Record<string, unknown> = {};
    if (options?.status && options.status !== "all") match.status = options.status;
    const rows = await EventDeadLetterModel.aggregate([
      { $match: match },
      { $sort: { lastDeadAt: -1, eventId: 1 } },
      { $limit: limit * 2 },
      { $lookup: { from: "event_outbox", localField: "eventId", foreignField: "eventId", as: "event" } },
      { $unwind: "$event" },
      ...(text(options?.topic) ? [{ $match: { "event.topic": text(options?.topic) } }] : []),
      { $limit: limit },
    ]);
    return rows.map((row: any) => {
      const versions = resolveRowVersions(row.event);
      return {
        id: String(row.id), eventId: String(row.eventId), topic: String(row.event.topic), key: String(row.event.key),
        aggregateId: String(row.event.aggregateId), correlationId: String(row.event.correlationId),
        schemaVersion: versions.schemaVersion, aggregateVersion: versions.aggregateVersion, version: versions.version,
        payload: clone(row.event.payload), source: row.event.source ?? null, attempts: Number(row.event.attempts), maxAttempts: Number(row.event.maxAttempts),
        lastError: row.event.lastError ?? null, firstDeadAt: iso(row.firstDeadAt), lastDeadAt: iso(row.lastDeadAt), deadCount: Number(row.deadCount),
        replayCount: Number(row.replayCount), lastReplayAt: nullableIso(row.lastReplayAt), status: row.status,
        createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
      };
    });
  }

  async listDeadLetterReplayAudit(options?: { eventId?: string; limit?: number }): Promise<EventDeadLetterReplayAuditItem[]> {
    const filter = text(options?.eventId) ? { eventId: text(options?.eventId) } : {};
    const rows = await EventReplayAuditModel.find(filter).sort({ requestedAt: -1, id: -1 }).limit(boundedInt(options?.limit, 200, 1, 20_000)).lean();
    return rows.map((row: any) => ({ ...row, _id: undefined, requestedAt: iso(row.requestedAt) })) as EventDeadLetterReplayAuditItem[];
  }

  async replayDeadLetter(eventIdRaw: string, options?: EventDeadLetterReplayOptions): Promise<EventDeadLetterReplayResult> {
    const eventId = text(eventIdRaw);
    const now = new Date();
    return withMongoTransaction(async (session) => {
      const current = await EventOutboxModel.findOne({ eventId }).session(session).lean();
      const previousStatus = (current?.status as EventOutboxStatus | undefined) ?? null;
      let nextStatus = previousStatus;
      let outcome: EventDeadLetterReplayOutcome = "not_found";
      let attemptsAfter = current ? Number(current.attempts) : null;
      if (current?.status === "dead") {
        const resetAttempts = options?.resetAttempts !== false;
        attemptsAfter = resetAttempts ? 0 : Number(current.attempts);
        await EventOutboxModel.updateOne(
          { eventId, status: "dead" },
          { $set: { status: "pending", nextAttemptAt: new Date(options?.nextAttemptAt || now), claimedAt: null, claimedBy: null, dispatchedAt: null, attempts: attemptsAfter } },
          { session },
        );
        await EventDeadLetterModel.updateOne(
          { eventId },
          { $set: { status: "requeued", lastReplayAt: now }, $inc: { replayCount: 1 } },
          { session },
        );
        outcome = "requeued";
        nextStatus = "pending";
      } else if (current && ["pending", "failed", "processing"].includes(current.status)) outcome = "already_queued";
      else if (current) outcome = "not_dead";
      const auditId = `dlq_replay_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
      await EventReplayAuditModel.create([{
        id: auditId, eventId, requestedAt: now, requestedBy: text(options?.requestedBy) || "manual", reason: text(options?.reason) || null,
        outcome, previousStatus, nextStatus, attemptsBefore: current ? Number(current.attempts) : null, attemptsAfter, errorSnapshot: current?.lastError || null,
      }], { session });
      return { eventId, outcome, previousStatus, nextStatus, auditId };
    });
  }

  async replayDeadLetters(options?: EventDeadLetterReplayBatchOptions): Promise<EventDeadLetterReplayBatchResult> {
    const deadLetters = await this.listDeadLetters({ topic: options?.topic, status: "dead", limit: boundedInt(options?.limit, 25, 1, 1000) });
    const results: EventDeadLetterReplayResult[] = [];
    for (const item of deadLetters) results.push(await this.replayDeadLetter(item.eventId, options));
    const requeued = results.filter((item) => item.outcome === "requeued").length;
    return { requested: results.length, requeued, skipped: results.length - requeued, results };
  }

  async getStats(): Promise<EventOutboxStats> {
    const now = new Date();
    const [statuses, due, deadLetters, deadLetterReplayAudit, dispatchRuns] = await Promise.all([
      EventOutboxModel.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
      EventOutboxModel.countDocuments({ status: { $in: ["pending", "failed"] }, nextAttemptAt: { $lte: now } }),
      EventDeadLetterModel.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
      EventReplayAuditModel.estimatedDocumentCount(),
      EventDispatchRunModel.estimatedDocumentCount(),
    ]);
    const status = Object.fromEntries(statuses.map((row: any) => [row._id, Number(row.count)]));
    const dead = Object.fromEntries(deadLetters.map((row: any) => [row._id, Number(row.count)]));
    return {
      total: Object.values(status).reduce((sum: number, value) => sum + Number(value), 0),
      pending: status.pending || 0, processing: status.processing || 0, failed: status.failed || 0, dispatched: status.dispatched || 0, dead: status.dead || 0,
      deadLetterOpen: dead.dead || 0, deadLetterRequeued: dead.requeued || 0, deadLetterResolved: dead.resolved || 0,
      deadLetterReplayAudit, due, dispatchRuns,
    };
  }

  async deleteByEventIdPrefix(prefixRaw: string): Promise<number> {
    const prefix = text(prefixRaw);
    if (!prefix) return 0;
    const regex = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
    return withMongoTransaction(async (session) => {
      const result = await EventOutboxModel.deleteMany({ eventId: regex }, { session });
      await Promise.all([
        EventDeadLetterModel.deleteMany({ eventId: regex }, { session }),
        EventReplayAuditModel.deleteMany({ eventId: regex }, { session }),
      ]);
      return Number(result.deletedCount || 0);
    });
  }
}

export class EventOutboxDispatcher {
  private readonly repository: EventOutboxRepository;
  private readonly brokerOverride: EventBrokerPublisher | null;
  private readonly readinessBrokerOverrides: readonly EventBrokerPublisher[] | null;
  private readonly options: NormalizedEventOutboxDispatcherOptions;
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private startupPromise: Promise<void> | null = null;
  private pollPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private lifecycleGeneration = 0;
  private readonly connectedProviders = new Set<EventBrokerProvider>();
  private lastRunAt: string | null = null;

  constructor(repository?: EventOutboxRepository, broker?: EventBrokerPublisher, options?: EventOutboxDispatcherOptions) {
    assertEventingGuardrails();
    this.repository = repository || eventOutboxRepository;
    this.brokerOverride = broker || null;
    this.readinessBrokerOverrides = options?.readinessBrokers
      ? Object.freeze([...options.readinessBrokers])
      : null;
    this.options = {
      enabled: options?.enabled ?? (env.EVENT_OUTBOX_ENABLED && env.EVENT_OUTBOX_DISPATCHER_ENABLED),
      consumerId: normalizeConsumerId(options?.consumerId),
      batchSize: boundedInt(options?.batchSize, env.EVENT_OUTBOX_BATCH_SIZE, 1, 500),
      pollIntervalMs: boundedInt(options?.pollIntervalMs, env.EVENT_OUTBOX_POLL_INTERVAL_MS, 100, 86_400_000),
      retryBaseMs: boundedInt(options?.retryBaseMs, env.EVENT_OUTBOX_RETRY_BASE_MS, 100, 86_400_000),
      retryMaxMs: boundedInt(options?.retryMaxMs, env.EVENT_OUTBOX_RETRY_MAX_MS, 100, 86_400_000),
      claimTtlMs: boundedInt(options?.claimTtlMs, env.EVENT_OUTBOX_CLAIM_TTL_MS, 100, 86_400_000),
    };
  }

  getStatus() {
    const provider = this.brokerOverride?.provider || (env.EVENT_BROKER_ROUTING_MODE === "policy" ? "mixed" : env.EVENT_BROKER_PROVIDER);
    const requiredProviders = this.requiredBrokers().map((broker) => broker.provider);
    const connected = this.started
      && this.options.enabled
      && requiredProviders.length > 0
      && requiredProviders.every((requiredProvider) => this.connectedProviders.has(requiredProvider));
    return { started: this.started, enabled: this.options.enabled, brokerProvider: provider, consumerId: this.options.consumerId, batchSize: this.options.batchSize, pollIntervalMs: this.options.pollIntervalMs, lastRunAt: this.lastRunAt, connected };
  }

  /** Observe the publisher lifecycle and reconnect when it reports unhealthy. */
  async checkReadiness(): Promise<boolean> {
    if (!this.options.enabled) return true;
    if (!this.started) return false;
    return this.connectRequiredBrokers(this.lifecycleGeneration, false);
  }

  async dispatchOnce(): Promise<EventOutboxDispatchResult> {
    if (!this.options.enabled) return { claimed: 0, dispatched: 0, failed: 0, dead: 0, skipped: true, reason: "disabled", provider: this.defaultProvider() };
    const startedAt = nowIso();
    const batch = await this.repository.claimBatch({ consumerId: this.options.consumerId, limit: this.options.batchSize, claimTtlMs: this.options.claimTtlMs });
    let dispatched = 0;
    let failed = 0;
    let dead = 0;
    let unavailable = false;
    const providers = new Set<EventBrokerProvider>();
    for (const event of batch) {
      const broker = this.resolveBroker(event.topic);
      providers.add(broker.provider);
      try {
        if (!this.connectedProviders.has(broker.provider)) {
          await broker.publisher.connect();
          this.connectedProviders.add(broker.provider);
        }
        const normalizedVersions = resolveRowVersions(event);
        const wire = serializeEnvelopeForWire(
          {
            ...event,
            schemaVersion: normalizedVersions.schemaVersion,
            aggregateVersion: normalizedVersions.aggregateVersion,
            version: normalizedVersions.version,
          },
          {
            mode: env.EVENT_ENVELOPE_VERSION_MODE,
            source: event.source || "",
          },
        );
        await broker.publisher.publish({
          topic: event.topic,
          key: event.key,
          payload: wire.payload,
          headers: wire.headers,
        });
        const updated = await this.repository.markDispatched(event.eventId);
        await this.repository.upsertConsumerOffset({ consumerId: this.options.consumerId, topic: event.topic, eventId: event.eventId, dispatchedAt: updated?.dispatchedAt || nowIso() });
        dispatched += 1;
      } catch (error) {
        this.connectedProviders.delete(broker.provider);
        if (sanitizeError(error).toLowerCase().includes("required for")) unavailable = true;
        const updated = await this.repository.markFailed(event.eventId, formatError(error), { retryDelayMs: retryBackoffMs(event.attempts, this.options.retryBaseMs, this.options.retryMaxMs) });
        if (updated?.status === "dead") dead += 1; else failed += 1;
      }
    }
    const provider = providers.size > 1 ? "mixed" : providers.values().next().value || this.defaultProvider();
    const status: EventOutboxDispatchRunCollectionItem["status"] = batch.length === 0 ? "skipped" : failed || dead ? (dispatched ? "partial" : "failed") : "success";
    await this.repository.recordDispatchRun({ id: `dispatch_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`, consumerId: this.options.consumerId, provider, startedAt, finishedAt: nowIso(), claimed: batch.length, dispatched, failed, dead, status, reason: batch.length ? null : "empty_batch" });
    return { claimed: batch.length, dispatched, failed, dead, skipped: false, reason: unavailable && !dispatched ? "broker_unavailable" : "ok", provider };
  }

  async start() {
    if (this.stopPromise) await this.stopPromise;
    if (this.started) return this.getStatus();
    this.started = true;
    const generation = ++this.lifecycleGeneration;
    if (!this.options.enabled) return this.getStatus();

    const startup = this.initialize(generation);
    this.startupPromise = startup;
    void startup.then(() => {
      if (this.startupPromise === startup) this.startupPromise = null;
    }, () => {
      if (this.startupPromise === startup) this.startupPromise = null;
    });
    this.timer = setInterval(() => void this.pollOnce(generation), this.options.pollIntervalMs);
    return this.getStatus();
  }

  async stop() {
    if (this.stopPromise) return this.stopPromise;
    const stopping = this.stopCurrentGeneration();
    this.stopPromise = stopping;
    try {
      await stopping;
    } finally {
      if (this.stopPromise === stopping) this.stopPromise = null;
    }
  }

  private async stopCurrentGeneration(): Promise<void> {
    this.started = false;
    this.lifecycleGeneration += 1;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const startup = this.startupPromise;
    if (startup) await startup;
    const activePoll = this.pollPromise;
    if (activePoll) await activePoll;
    if (this.brokerOverride) await this.brokerOverride.close();
    else if (this.readinessBrokerOverrides) {
      await Promise.all(this.requiredBrokers().map((broker) => broker.close()));
    } else {
      await closeAllEventBrokerPublishers();
    }
    this.connectedProviders.clear();
  }

  private defaultProvider(): EventBrokerProvider | "mixed" { return env.EVENT_BROKER_ROUTING_MODE === "policy" ? "mixed" : env.EVENT_BROKER_PROVIDER === "rabbitmq" ? "rabbitmq" : "kafka"; }
  private requiredBrokers(): EventBrokerPublisher[] {
    const configured = this.brokerOverride
      ? [this.brokerOverride]
      : this.readinessBrokerOverrides || getRequiredEventBrokerPublishers();
    return [...new Map(configured.map((broker) => [broker.provider, broker])).values()];
  }
  private isGenerationActive(generation: number): boolean {
    return this.started && this.lifecycleGeneration === generation;
  }
  private async connectRequiredBrokers(generation: number, logFailures: boolean): Promise<boolean> {
    const brokers = this.requiredBrokers();
    const outcomes = await Promise.all(brokers.map(async (broker) => {
      try {
        await broker.checkReadiness();
        return { broker, connected: true as const };
      } catch (error) {
        if (logFailures) {
          logger.warn(
            { provider: broker.provider, error: formatError(error) },
            "event_outbox_dispatcher_broker_warmup_failed",
          );
        }
        return { broker, connected: false as const };
      }
    }));
    const active = this.isGenerationActive(generation);
    for (const outcome of outcomes) {
      if (active && outcome.connected) this.connectedProviders.add(outcome.broker.provider);
      else this.connectedProviders.delete(outcome.broker.provider);
    }
    return active && outcomes.length > 0 && outcomes.every((outcome) => outcome.connected);
  }
  private async initialize(generation: number) {
    await this.connectRequiredBrokers(generation, true);
    if (!this.isGenerationActive(generation)) return;
    await this.pollOnce(generation);
  }
  private resolveBroker(topic: string) {
    if (this.brokerOverride) return { provider: this.brokerOverride.provider, publisher: this.brokerOverride };
    const resolved = getEventBrokerPublisherForTopic(topic);
    return { provider: resolved.decision.selectedProvider, publisher: resolved.publisher };
  }
  private async pollOnce(generation = this.lifecycleGeneration) {
    if (!this.isGenerationActive(generation)) return;
    if (this.pollPromise) return this.pollPromise;
    const poll = (async () => {
      try {
        await this.dispatchOnce();
        if (this.isGenerationActive(generation)) this.lastRunAt = nowIso();
      }
      catch (error) { logger.error({ error: formatError(error) }, "event_outbox_dispatcher_tick_failed"); }
    })();
    this.pollPromise = poll;
    try {
      await poll;
    } finally {
      if (this.pollPromise === poll) this.pollPromise = null;
    }
  }
}

export const eventOutboxRepository = new EventOutboxRepository();
let singletonDispatcher: EventOutboxDispatcher | null = null;
export function getEventOutboxDispatcher() {
  if (!singletonDispatcher) singletonDispatcher = new EventOutboxDispatcher(eventOutboxRepository, undefined, { enabled: env.EVENT_OUTBOX_ENABLED && env.EVENT_OUTBOX_DISPATCHER_ENABLED, consumerId: normalizeConsumerId(env.CPO_ENGINE_INSTANCE_ID) });
  return singletonDispatcher;
}
export async function startEventOutboxDispatcher() { return getEventOutboxDispatcher().start(); }
export async function stopEventOutboxDispatcher() { if (singletonDispatcher) await singletonDispatcher.stop(); }
