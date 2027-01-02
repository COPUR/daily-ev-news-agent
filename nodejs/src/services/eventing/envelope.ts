import {
  computeOverlapLegacyVersion,
  getEventContract,
  type CanonicalEventEnvelope,
  type EventEnvelopeVersionMode,
} from "./contractRegistry.js";

export type { CanonicalEventEnvelope } from "./contractRegistry.js";

export interface CanonicalEventEnvelopeBuildInput<
  TPayload,
  TTopic extends string = string,
> {
  topic: TTopic;
  key: string;
  payload: TPayload;
  offset: number;
  aggregateId?: string | null;
  correlationId?: string | null;
  schemaVersion?: number;
  aggregateVersion?: number | null;
  /** @deprecated Overlap-period input alias; use explicit schemaVersion and aggregateVersion. */
  version?: number;
  occurredAt?: string;
  eventId?: string | null;
  idempotencyKey?: string | null;
  eventIdPrefix?: string;
}

export interface SerializedWireEnvelope {
  payload: Record<string, unknown>;
  headers: Record<string, string>;
}

function normalizeText(raw: unknown): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeVersion(raw: unknown): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 1;
  return Math.max(1, Math.floor(parsed));
}

function normalizeNullableVersion(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(1, Math.floor(parsed));
}

function normalizeOffset(raw: unknown): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 1;
  return Math.max(1, Math.floor(parsed));
}

function buildEventId(prefixRaw: string, offsetRaw: number): string {
  const prefix = normalizeText(prefixRaw) || "evt_";
  const offset = normalizeOffset(offsetRaw);
  return `${prefix}${String(offset).padStart(8, "0")}`;
}

export function createCanonicalEventEnvelope<
  TPayload,
  TTopic extends string = string,
>(input: CanonicalEventEnvelopeBuildInput<TPayload, TTopic>): CanonicalEventEnvelope<TPayload, TTopic> {
  const key = normalizeText(input.key) || "default";
  const aggregateId = normalizeText(input.aggregateId) || key;
  const correlationId = normalizeText(input.correlationId) || aggregateId;
  const offset = normalizeOffset(input.offset);
  const occurredAt = normalizeText(input.occurredAt) || new Date().toISOString();
  const eventId = normalizeText(input.eventId) || buildEventId(input.eventIdPrefix || "evt_", offset);
  const idempotencyKey = normalizeText(input.idempotencyKey) || eventId;

  const contract = getEventContract(input.topic);
  let schemaVersion: number;
  let aggregateVersion: number | null;

  if (contract?.legacyVersionSemantics === "aggregate_version") {
    schemaVersion = input.schemaVersion !== undefined
      ? normalizeVersion(input.schemaVersion)
      : contract.currentSchemaVersion;
    aggregateVersion = input.aggregateVersion !== undefined && input.aggregateVersion !== null
      ? normalizeVersion(input.aggregateVersion)
      : (input.version !== undefined ? normalizeVersion(input.version) : 1);
  } else {
    schemaVersion = input.schemaVersion !== undefined
      ? normalizeVersion(input.schemaVersion)
      : (input.version !== undefined ? normalizeVersion(input.version) : (contract?.currentSchemaVersion ?? 1));
    aggregateVersion = input.aggregateVersion !== undefined
      ? normalizeNullableVersion(input.aggregateVersion)
      : null;
  }

  const version = computeOverlapLegacyVersion(contract, schemaVersion, aggregateVersion);
  return {
    eventId,
    idempotencyKey,
    topic: input.topic,
    key,
    aggregateId,
    correlationId,
    schemaVersion,
    aggregateVersion,
    version,
    payload: input.payload,
    offset,
    occurredAt,
    id: eventId,
    publishedAt: occurredAt,
  };
}

export function serializeEnvelopeForWire<
  TPayload,
  TTopic extends string = string,
>(
  envelope: CanonicalEventEnvelope<TPayload, TTopic>,
  options?: {
    mode?: EventEnvelopeVersionMode;
    source?: string | null;
    extraHeaders?: Record<string, string>;
  },
): SerializedWireEnvelope {
  const mode: EventEnvelopeVersionMode = options?.mode === "strict" ? "strict" : "overlap";
  const payload: Record<string, unknown> = {
    eventId: envelope.eventId,
    idempotencyKey: envelope.idempotencyKey,
    topic: envelope.topic,
    key: envelope.key,
    aggregateId: envelope.aggregateId,
    correlationId: envelope.correlationId,
    schemaVersion: envelope.schemaVersion,
    aggregateVersion: envelope.aggregateVersion,
    occurredAt: envelope.occurredAt,
    payload: envelope.payload,
  };
  const headers: Record<string, string> = {
    eventId: envelope.eventId,
    idempotencyKey: envelope.idempotencyKey,
    aggregateId: envelope.aggregateId,
    correlationId: envelope.correlationId,
    schemaVersion: String(envelope.schemaVersion),
    envelopeVersionMode: mode,
    occurredAt: envelope.occurredAt,
    ...(envelope.aggregateVersion !== null ? { aggregateVersion: String(envelope.aggregateVersion) } : {}),
    ...(options?.source !== undefined ? { source: options.source || "" } : {}),
    ...(options?.extraHeaders || {}),
  };

  if (mode === "overlap") {
    payload.version = envelope.version;
    headers.version = String(envelope.version);
  }

  return { payload, headers };
}
