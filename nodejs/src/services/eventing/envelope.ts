export interface CanonicalEventEnvelope<
  TPayload,
  TTopic extends string = string,
> {
  eventId: string;
  idempotencyKey: string;
  topic: TTopic;
  key: string;
  aggregateId: string;
  correlationId: string;
  version: number;
  payload: TPayload;
  offset: number;
  occurredAt: string;
  // Backward compatibility aliases for existing consumers.
  id: string;
  publishedAt: string;
}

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
  version?: number;
  occurredAt?: string;
  eventId?: string | null;
  idempotencyKey?: string | null;
  eventIdPrefix?: string;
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
  const version = normalizeVersion(input.version);
  return {
    eventId,
    idempotencyKey,
    topic: input.topic,
    key,
    aggregateId,
    correlationId,
    version,
    payload: input.payload,
    offset,
    occurredAt,
    id: eventId,
    publishedAt: occurredAt,
  };
}
