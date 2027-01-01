import type { DedupEventTopic } from "./types.js";
import {
  createCanonicalEventEnvelope,
  type CanonicalEventEnvelope,
} from "../eventing/envelope.js";
import { env } from "../../config/env.js";
import { formatError } from "../../utils/errors.js";
import { logger } from "../../utils/logger.js";
import { eventOutboxRepository } from "../eventing/outbox.js";

export interface DedupEventEnvelope<TPayload extends Record<string, unknown> = Record<string, unknown>>
  extends CanonicalEventEnvelope<TPayload, DedupEventTopic> {}

export type DedupEventEnvelopeInput<TPayload extends Record<string, unknown> = Record<string, unknown>> =
  | DedupEventEnvelope<TPayload>
  | (Omit<DedupEventEnvelope<TPayload>, "schemaVersion" | "aggregateVersion"> & {
      schemaVersion?: number;
      aggregateVersion?: number | null;
    });

type DedupEventHandler<TPayload extends Record<string, unknown> = Record<string, unknown>> =
  (event: DedupEventEnvelope<TPayload>) => Promise<void> | void;

type DedupSubscriptionOptions = {
  idempotency?: {
    enabled?: boolean;
    maxTrackedKeys?: number;
  };
};

type InternalDedupSubscription = {
  handler: DedupEventHandler;
  idempotencyEnabled: boolean;
  maxTrackedKeys: number;
  processedKeys: Set<string>;
};

function normalizeText(raw: string): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizePositiveInt(raw: number | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(Math.floor(parsed), max));
}

function eventIdempotencyKey(event: DedupEventEnvelope<Record<string, unknown>>): string {
  return normalizeText((event as any).idempotencyKey || event.eventId || event.id || "");
}

function rememberProcessedKey(subscription: InternalDedupSubscription, keyRaw: string): void {
  if (!subscription.idempotencyEnabled) return;
  const key = normalizeText(keyRaw);
  if (!key) return;
  subscription.processedKeys.add(key);
  while (subscription.processedKeys.size > subscription.maxTrackedKeys) {
    const first = subscription.processedKeys.values().next().value;
    if (!first) break;
    subscription.processedKeys.delete(first);
  }
}

export class InMemoryDedupEventBus {
  private readonly handlers = new Map<DedupEventTopic, InternalDedupSubscription[]>();
  private readonly events: DedupEventEnvelope[] = [];
  private offset = 0;

  subscribe<TPayload extends Record<string, unknown> = Record<string, unknown>>(
    topic: DedupEventTopic,
    handler: DedupEventHandler<TPayload>,
    options?: DedupSubscriptionOptions,
  ): () => void {
    const list = this.handlers.get(topic) || [];
    const idempotencyEnabled = options?.idempotency?.enabled !== false;
    const maxTrackedKeys = normalizePositiveInt(options?.idempotency?.maxTrackedKeys, 10_000, 100, 1_000_000);
    const entry: InternalDedupSubscription = {
      handler: handler as DedupEventHandler,
      idempotencyEnabled,
      maxTrackedKeys,
      processedKeys: new Set<string>(),
    };
    list.push(entry);
    this.handlers.set(topic, list);
    return () => {
      const current = this.handlers.get(topic) || [];
      this.handlers.set(
        topic,
        current.filter((item) => item.handler !== handler),
      );
    };
  }

  async publish<TPayload extends Record<string, unknown> = Record<string, unknown>>(
    topic: DedupEventTopic,
    keyRaw: string,
    payload: TPayload,
  ): Promise<DedupEventEnvelope<TPayload>> {
    const key = normalizeText(keyRaw) || "default";
    this.offset += 1;
    const event = createCanonicalEventEnvelope<TPayload, DedupEventTopic>({
      topic,
      key,
      payload,
      offset: this.offset,
      aggregateId: key,
      correlationId: key,
      schemaVersion: 1,
      aggregateVersion: null,
      eventIdPrefix: "dedup_evt_",
    });
    return this.publishEnvelope(event);
  }

  async publishEnvelope<TPayload extends Record<string, unknown> = Record<string, unknown>>(
    eventRaw: DedupEventEnvelopeInput<TPayload>,
  ): Promise<DedupEventEnvelope<TPayload>> {
    const key = normalizeText(eventRaw.key) || "default";
    const event: DedupEventEnvelope<TPayload> = createCanonicalEventEnvelope<TPayload, DedupEventTopic>({
      topic: eventRaw.topic,
      key,
      payload: eventRaw.payload,
      offset: normalizePositiveInt(eventRaw.offset, 1, 1, Number.MAX_SAFE_INTEGER),
      aggregateId: normalizeText(eventRaw.aggregateId) || key,
      correlationId: normalizeText(eventRaw.correlationId) || normalizeText(eventRaw.aggregateId) || key,
      schemaVersion: eventRaw.schemaVersion,
      aggregateVersion: eventRaw.aggregateVersion,
      version: eventRaw.version,
      occurredAt: eventRaw.occurredAt,
      eventId: normalizeText(eventRaw.eventId || eventRaw.id),
      idempotencyKey: normalizeText((eventRaw as any).idempotencyKey || eventRaw.eventId || eventRaw.id),
      eventIdPrefix: "dedup_evt_",
    });
    this.offset = Math.max(this.offset, event.offset);

    if (env.EVENT_OUTBOX_ENABLED) {
      try {
        await eventOutboxRepository.enqueue(event, {
          source: "dedup_engine.event_bus",
        });
      } catch (error) {
        const payload = {
          topic: event.topic,
          key: event.key,
          eventId: event.eventId,
          idempotencyKey: event.idempotencyKey,
          error: formatError(error),
        };
        if (env.EVENT_OUTBOX_STRICT) {
          logger.error(payload, "dedup_event_outbox_enqueue_failed");
          throw error;
        }
        logger.warn(payload, "dedup_event_outbox_enqueue_failed");
      }
    }

    this.events.push(event);
    const handlers = this.handlers.get(event.topic) || [];
    for (const subscription of handlers) {
      const dedupeKey = eventIdempotencyKey(event as DedupEventEnvelope<Record<string, unknown>>);
      if (subscription.idempotencyEnabled && dedupeKey && subscription.processedKeys.has(dedupeKey)) {
        continue;
      }
      await subscription.handler(event as DedupEventEnvelope);
      rememberProcessedKey(subscription, dedupeKey);
    }
    return event;
  }

  listEventsByKey(keyRaw: string): DedupEventEnvelope[] {
    const key = normalizeText(keyRaw) || "default";
    return this.events.filter((item) => item.key === key);
  }
}
