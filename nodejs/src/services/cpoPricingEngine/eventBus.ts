export interface EngineEventEnvelope<TPayload> {
  topic: string;
  key: string;
  payload: TPayload;
  offset: number;
  publishedAt: string;
}

export interface EngineSubscriptionOptions<TPayload> {
  topic: string;
  groupId: string;
  concurrency?: number;
  handler: (event: EngineEventEnvelope<TPayload>) => Promise<void> | void;
}

interface InternalSubscription {
  topic: string;
  groupId: string;
  concurrency: number;
  queue: EngineEventEnvelope<unknown>[];
  active: number;
  handler: (event: EngineEventEnvelope<unknown>) => Promise<void> | void;
}

function normalizeText(raw: string): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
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
    const subscription: InternalSubscription = {
      topic,
      groupId,
      concurrency,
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

  async publish<TPayload>(topicRaw: string, keyRaw: string, payload: TPayload): Promise<EngineEventEnvelope<TPayload>> {
    const topic = normalizeText(topicRaw);
    const key = normalizeText(keyRaw) || "default";
    if (!topic) {
      throw new Error("topic is required.");
    }

    const offset = (this.offsetByTopic.get(topic) || 0) + 1;
    this.offsetByTopic.set(topic, offset);
    const envelope: EngineEventEnvelope<TPayload> = {
      topic,
      key,
      payload,
      offset,
      publishedAt: new Date().toISOString(),
    };

    for (const subscription of this.subscriptions.values()) {
      if (subscription.topic !== topic) continue;
      subscription.queue.push(envelope as unknown as EngineEventEnvelope<unknown>);
      this.queuedCount += 1;
      this.pump(subscription);
    }

    return envelope;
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
      subscription.active += 1;
      this.queuedCount -= 1;
      this.activeCount += 1;

      Promise.resolve(subscription.handler(event))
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
