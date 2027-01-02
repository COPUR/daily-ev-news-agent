import {
  createCanonicalEventEnvelope,
  type CanonicalEventEnvelope,
} from "../eventing/envelope.js";
import { env } from "../../config/env.js";
import { formatError } from "../../utils/errors.js";
import { logger } from "../../utils/logger.js";
import { eventOutboxRepository } from "../eventing/outbox.js";

export interface EngineEventEnvelope<TPayload> extends CanonicalEventEnvelope<TPayload, string> {}

export interface EnginePublishOptions {
  aggregateId?: string;
  correlationId?: string;
  schemaVersion?: number;
  aggregateVersion?: number | null;
  /** @deprecated Overlap-period alias; prefer schemaVersion and aggregateVersion. */
  version?: number;
}

export type EngineEventEnvelopeInput<TPayload> =
  | EngineEventEnvelope<TPayload>
  | (Omit<EngineEventEnvelope<TPayload>, "schemaVersion" | "aggregateVersion"> & {
      schemaVersion?: number;
      aggregateVersion?: number | null;
    });

export interface EngineSubscriptionIdempotencyOptions {
  enabled?: boolean;
  maxTrackedKeys?: number;
}

export interface EngineSubscriptionOptions<TPayload> {
  topic: string;
  groupId: string;
  concurrency?: number;
  idempotency?: EngineSubscriptionIdempotencyOptions;
  handler: (event: EngineEventEnvelope<TPayload>) => Promise<void> | void;
}

interface InternalSubscription {
  topic: string;
  groupId: string;
  concurrency: number;
  idempotencyEnabled: boolean;
  maxTrackedKeys: number;
  processedKeys: Set<string>;
  queue: EngineEventEnvelope<unknown>[];
  active: number;
  handler: (event: EngineEventEnvelope<unknown>) => Promise<void> | void;
}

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

function eventIdempotencyKey(event: EngineEventEnvelope<unknown>): string {
  return normalizeText((event as any).idempotencyKey || event.eventId || event.id || "");
}

function rememberProcessedKey(subscription: InternalSubscription, keyRaw: string): void {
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

export class InMemoryKafkaLikeEventBus {
  private readonly subscriptions = new Map<string, InternalSubscription>();
  private readonly offsetByTopic = new Map<string, number>();
  private queuedCount = 0;
  private activeCount = 0;
  private readonly idleWaiters: Array<{
    resolve: () => void;
    reject: (error: unknown) => void;
    timeoutId: NodeJS.Timeout;
  }> = [];

  subscribe<TPayload>(options: EngineSubscriptionOptions<TPayload>): () => void {
    const topic = normalizeText(options.topic);
    const groupId = normalizeText(options.groupId);
    if (!topic || !groupId) {
      throw new Error("topic and groupId are required.");
    }
    const mapKey = `${topic}::${groupId}`;
    if (this.subscriptions.has(mapKey)) {
      throw new Error(`Subscription for topic=${topic} and groupId=${groupId} already exists.`);
    }

    const concurrency = Math.max(1, Math.floor(Number(options.concurrency || 1)));
    const idempotencyEnabled = options.idempotency?.enabled !== false;
    const maxTrackedKeys = normalizePositiveInt(options.idempotency?.maxTrackedKeys, 10_000, 100, 1_000_000);
    const subscription: InternalSubscription = {
      topic,
      groupId,
      concurrency,
      idempotencyEnabled,
      maxTrackedKeys,
      processedKeys: new Set<string>(),
      queue: [],
      active: 0,
      handler: options.handler as (event: EngineEventEnvelope<unknown>) => Promise<void> | void,
    };

    this.subscriptions.set(mapKey, subscription);
    return () => {
      this.subscriptions.delete(mapKey);
      this.flushIdle();
    };
  }

  async publish<TPayload>(
    topicRaw: string,
    keyRaw: string,
    payload: TPayload,
    options?: EnginePublishOptions,
  ): Promise<EngineEventEnvelope<TPayload>> {
    const topic = normalizeText(topicRaw);
    const key = normalizeText(keyRaw) || "default";
    if (!topic) {
      throw new Error("topic is required.");
    }

    const offset = (this.offsetByTopic.get(topic) || 0) + 1;
    this.offsetByTopic.set(topic, offset);
    const envelope: EngineEventEnvelope<TPayload> = createCanonicalEventEnvelope({
      topic,
      key,
      payload,
      offset,
      aggregateId: options?.aggregateId ?? key,
      correlationId: options?.correlationId ?? key,
      schemaVersion: options?.schemaVersion ?? options?.version ?? 1,
      aggregateVersion: options?.aggregateVersion ?? null,
      eventIdPrefix: "cpo_evt_",
    });

    await this.enqueueOutboxIfEnabled(envelope);
    this.dispatchToSubscriptions(envelope as unknown as EngineEventEnvelope<unknown>);
    return envelope;
  }

  async publishEnvelope<TPayload>(envelopeRaw: EngineEventEnvelopeInput<TPayload>): Promise<EngineEventEnvelope<TPayload>> {
    const topic = normalizeText(envelopeRaw.topic);
    if (!topic) {
      throw new Error("topic is required.");
    }
    const key = normalizeText(envelopeRaw.key) || "default";
    const normalized: EngineEventEnvelope<TPayload> = createCanonicalEventEnvelope({
      topic,
      key,
      payload: envelopeRaw.payload,
      offset: normalizePositiveInt(envelopeRaw.offset, 1, 1, Number.MAX_SAFE_INTEGER),
      aggregateId: normalizeText(envelopeRaw.aggregateId) || key,
      correlationId: normalizeText(envelopeRaw.correlationId) || normalizeText(envelopeRaw.aggregateId) || key,
      schemaVersion: envelopeRaw.schemaVersion,
      aggregateVersion: envelopeRaw.aggregateVersion,
      version: envelopeRaw.version,
      occurredAt: envelopeRaw.occurredAt,
      eventId: normalizeText(envelopeRaw.eventId || envelopeRaw.id),
      idempotencyKey: normalizeText((envelopeRaw as any).idempotencyKey || envelopeRaw.eventId || envelopeRaw.id),
      eventIdPrefix: "cpo_evt_",
    });
    const currentOffset = this.offsetByTopic.get(topic) || 0;
    this.offsetByTopic.set(topic, Math.max(currentOffset, normalized.offset));

    await this.enqueueOutboxIfEnabled(normalized);
    this.dispatchToSubscriptions(normalized as unknown as EngineEventEnvelope<unknown>);
    return normalized;
  }

  private async enqueueOutboxIfEnabled<TPayload>(envelope: EngineEventEnvelope<TPayload>): Promise<void> {
    if (!env.EVENT_OUTBOX_ENABLED) return;
    try {
      await eventOutboxRepository.enqueue(envelope, {
        source: "cpo_pricing_engine.event_bus",
      });
    } catch (error) {
      const payload = {
        topic: envelope.topic,
        key: envelope.key,
        eventId: envelope.eventId,
        idempotencyKey: (envelope as any).idempotencyKey || envelope.eventId,
        error: formatError(error),
      };
      if (env.EVENT_OUTBOX_STRICT) {
        logger.error(payload, "cpo_event_outbox_enqueue_failed");
        throw error;
      }
      logger.warn(payload, "cpo_event_outbox_enqueue_failed");
    }
  }

  private dispatchToSubscriptions(envelope: EngineEventEnvelope<unknown>): void {
    for (const subscription of this.subscriptions.values()) {
      if (subscription.topic !== envelope.topic) continue;
      subscription.queue.push(envelope as unknown as EngineEventEnvelope<unknown>);
      this.queuedCount += 1;
      this.pump(subscription);
    }
  }

  async waitForIdle(timeoutMs = 30_000): Promise<void> {
    if (this.queuedCount === 0 && this.activeCount === 0) return;

    await new Promise<void>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(new Error(`event_bus_timeout:waitForIdle exceeded ${timeoutMs}ms`));
      }, Math.max(100, Number(timeoutMs || 30_000)));
      this.idleWaiters.push({
        resolve,
        reject,
        timeoutId,
      });
    });
  }

  private pump(subscription: InternalSubscription) {
    while (subscription.active < subscription.concurrency && subscription.queue.length > 0) {
      const event = subscription.queue.shift() as EngineEventEnvelope<unknown>;
      this.queuedCount -= 1;
      const idempotencyKey = eventIdempotencyKey(event);
      if (subscription.idempotencyEnabled && idempotencyKey && subscription.processedKeys.has(idempotencyKey)) {
        this.flushIdle();
        continue;
      }
      subscription.active += 1;
      this.activeCount += 1;

      Promise.resolve(subscription.handler(event))
        .then(() => {
          rememberProcessedKey(subscription, idempotencyKey);
        })
        .catch(() => undefined)
        .finally(() => {
          subscription.active -= 1;
          this.activeCount -= 1;
          this.pump(subscription);
          this.flushIdle();
        });
    }
  }

  private flushIdle() {
    if (this.queuedCount !== 0 || this.activeCount !== 0) return;
    while (this.idleWaiters.length > 0) {
      const waiter = this.idleWaiters.shift() as {
        resolve: () => void;
        reject: (error: unknown) => void;
        timeoutId: NodeJS.Timeout;
      };
      clearTimeout(waiter.timeoutId);
      waiter.resolve();
    }
  }
}
