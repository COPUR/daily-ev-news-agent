import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";

export type EventBrokerProvider = "kafka" | "rabbitmq";

export type EventBrokerMessage = {
  topic: string;
  key: string;
  payload: unknown;
  headers?: Record<string, string>;
};

export interface EventBrokerPublisher {
  readonly provider: EventBrokerProvider;
  connect(): Promise<void>;
  publish(message: EventBrokerMessage): Promise<void>;
  close(): Promise<void>;
}

export type EventBrokerRoutingDecision = {
  topic: string;
  selectedProvider: EventBrokerProvider;
  recommendedProvider: EventBrokerProvider | null;
  reason: string;
  warning: string | null;
};

function normalizeText(raw: unknown): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeTopic(raw: unknown): string {
  const topic = normalizeText(raw);
  if (!topic) {
    throw new Error("topic is required.");
  }
  return topic;
}

function normalizeKey(raw: unknown): string {
  return normalizeText(raw) || "default";
}

function normalizeHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object") return {};
  const source = raw as Record<string, unknown>;
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    const normalizedKey = normalizeText(key);
    if (!normalizedKey) continue;
    output[normalizedKey] = String(value ?? "");
  }
  return output;
}

function payloadToJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return JSON.stringify({ serializationError: true });
  }
}

function topicMatchesPattern(topicLower: string, patternRaw: string): boolean {
  const pattern = normalizeText(patternRaw).toLowerCase();
  if (!pattern) return false;
  if (!pattern.includes("*")) {
    return topicLower === pattern;
  }
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const wildcardRegex = new RegExp(`^${escaped.replace(/\*/g, ".*")}$`);
  return wildcardRegex.test(topicLower);
}

function findTopicOverride(topicLower: string, patterns: string[]): string | null {
  for (const pattern of Array.isArray(patterns) ? patterns : []) {
    if (topicMatchesPattern(topicLower, pattern)) {
      return normalizeText(pattern).toLowerCase();
    }
  }
  return null;
}

function isTaskLikeTopic(topicLower: string): boolean {
  return [
    ".requested",
    ".request",
    ".command",
    ".task",
    ".job",
    ".notification",
    ".authorize",
    ".workflow",
    ".retry",
    ".recover",
    ".convert",
    ".post",
  ].some((marker) => topicLower.includes(marker));
}

function isStreamLikeTopic(topicLower: string): boolean {
  return [
    ".stream",
    ".ingested",
    ".changed",
    ".snapshot",
    ".metrics",
    ".telemetry",
    ".analytics",
    ".tracking",
    ".security",
    ".logs",
    ".events",
    ".completed",
  ].some((marker) => topicLower.includes(marker));
}

function parseRecommendedProvider(topicRaw: string): {
  provider: EventBrokerProvider | null;
  reason: string;
} {
  const topic = normalizeTopic(topicRaw).toLowerCase();
  const rabbitOverride = findTopicOverride(topic, env.EVENT_BROKER_RABBITMQ_TOPICS);
  if (rabbitOverride) {
    return {
      provider: "rabbitmq",
      reason: `override:EVENT_BROKER_RABBITMQ_TOPICS:${rabbitOverride}`,
    };
  }
  const kafkaOverride = findTopicOverride(topic, env.EVENT_BROKER_KAFKA_TOPICS);
  if (kafkaOverride) {
    return {
      provider: "kafka",
      reason: `override:EVENT_BROKER_KAFKA_TOPICS:${kafkaOverride}`,
    };
  }

  const taskLike = isTaskLikeTopic(topic);
  const streamLike = isStreamLikeTopic(topic);

  if (taskLike && !streamLike) {
    return {
      provider: "rabbitmq",
      reason: "policy:rabbitmq_for_background_tasks_and_app_communication",
    };
  }
  if (streamLike && !taskLike) {
    return {
      provider: "kafka",
      reason: "policy:kafka_for_realtime_streaming_and_replayable_data",
    };
  }
  return {
    provider: null,
    reason: "policy:no_strong_match_fallback_to_default_provider",
  };
}

function evaluateRoutingDecision(topicRaw: string): EventBrokerRoutingDecision {
  assertEventingGuardrails();
  const topic = normalizeTopic(topicRaw);
  const defaultProvider: EventBrokerProvider = env.EVENT_BROKER_PROVIDER === "rabbitmq" ? "rabbitmq" : "kafka";
  const recommendation = parseRecommendedProvider(topic);
  const selectedProvider: EventBrokerProvider = env.EVENT_BROKER_ROUTING_MODE === "policy"
    ? recommendation.provider || defaultProvider
    : defaultProvider;

  let warning: string | null = null;
  if (recommendation.provider && selectedProvider !== recommendation.provider) {
    warning =
      `Topic ${topic} is recommended for ${recommendation.provider} by guardrail policy ` +
      `(${recommendation.reason}) but selected provider is ${selectedProvider}.`;
    if (env.EVENT_BROKER_GUARDRAIL_MODE === "strict") {
      throw new Error(`Broker guardrail violation: ${warning}`);
    }
  }

  return {
    topic,
    selectedProvider,
    recommendedProvider: recommendation.provider,
    reason: recommendation.reason,
    warning,
  };
}

export class KafkaEventBrokerPublisher implements EventBrokerPublisher {
  readonly provider: EventBrokerProvider = "kafka";
  private producer: any | null = null;
  private connected = false;

  async connect(): Promise<void> {
    if (this.connected && this.producer) return;
    const moduleRef = await import("kafkajs");
    const Kafka = (moduleRef as any).Kafka;
    if (!Kafka) {
      throw new Error("KafkaJS module is unavailable. Install `kafkajs`.");
    }
    const brokers = String(env.KAFKA_BROKERS_CSV || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (!brokers.length) {
      throw new Error("KAFKA_BROKERS_CSV is required for kafka provider.");
    }
    const clientId = normalizeText(env.KAFKA_CLIENT_ID) || "daily-ev-news-agent-node";
    const kafka = new Kafka({ clientId, brokers });
    const legacyPartitioner = (moduleRef as any).Partitioners?.LegacyPartitioner;
    const producerOptions = {
      idempotent: true,
      allowAutoTopicCreation: false,
      retry: { initialRetryTime: 300, retries: 8, maxRetryTime: 30_000 },
      ...(legacyPartitioner ? { createPartitioner: legacyPartitioner } : {}),
    };
    this.producer = kafka.producer(producerOptions);
    await this.producer.connect();
    this.connected = true;
  }

  async publish(message: EventBrokerMessage): Promise<void> {
    await this.connect();
    const producer = this.producer;
    if (!producer) throw new Error("Kafka producer is not connected.");
    const topicPrefix = normalizeText(env.KAFKA_TOPIC_PREFIX);
    const topic = `${topicPrefix}${normalizeTopic(message.topic)}`;
    const key = normalizeKey(message.key);
    const headers = normalizeHeaders(message.headers);
    await producer.send({
      topic,
      acks: -1,
      messages: [
        {
          key,
          value: payloadToJson(message.payload),
          headers,
        },
      ],
    });
  }

  async close(): Promise<void> {
    if (!this.producer) return;
    await this.producer.disconnect();
    this.producer = null;
    this.connected = false;
  }
}

export class RabbitMqEventBrokerPublisher implements EventBrokerPublisher {
  readonly provider: EventBrokerProvider = "rabbitmq";
  private connection: any | null = null;
  private channel: any | null = null;
  private connected = false;

  async connect(): Promise<void> {
    if (this.connected && this.connection && this.channel) return;
    const moduleRef = await import("amqplib");
    const connectFn = (moduleRef as any).connect;
    if (typeof connectFn !== "function") {
      throw new Error("amqplib module is unavailable. Install `amqplib`.");
    }
    const url = normalizeText(env.RABBITMQ_URL);
    if (!url) {
      throw new Error("RABBITMQ_URL is required for rabbitmq provider.");
    }
    const exchange = normalizeText(env.RABBITMQ_EXCHANGE) || "eventing.topic";
    this.connection = await connectFn(url);
    this.channel = await this.connection.createConfirmChannel();
    await this.channel.assertExchange(exchange, "topic", { durable: true });
    this.connected = true;
  }

  async publish(message: EventBrokerMessage): Promise<void> {
    await this.connect();
    const channel = this.channel;
    if (!channel) throw new Error("RabbitMQ channel is not connected.");
    const exchange = normalizeText(env.RABBITMQ_EXCHANGE) || "eventing.topic";
    const prefix = normalizeText(env.RABBITMQ_ROUTING_PREFIX);
    const routingKey = `${prefix}${normalizeTopic(message.topic)}`;
    const headers = normalizeHeaders(message.headers);
    const body = Buffer.from(payloadToJson(message.payload), "utf-8");
    const accepted = channel.publish(exchange, routingKey, body, {
      contentType: "application/json",
      persistent: true,
      headers,
    });
    if (!accepted) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          channel.off?.("error", onError);
          resolve();
        };
        const onError = (error: Error) => {
          channel.off?.("drain", onDrain);
          reject(error);
        };
        channel.once("drain", onDrain);
        channel.once("error", onError);
      });
    }
    await channel.waitForConfirms();
  }

  async close(): Promise<void> {
    if (this.channel) {
      await this.channel.close();
      this.channel = null;
    }
    if (this.connection) {
      await this.connection.close();
      this.connection = null;
    }
    this.connected = false;
  }
}

export function assertEventingGuardrails() {
  if (!env.EVENT_GUARDRAIL_MONGODB_ONLY) {
    throw new Error("Guardrail violation: EVENT_GUARDRAIL_MONGODB_ONLY must remain true.");
  }
  if (env.EVENT_BROKER_PROVIDER !== "kafka" && env.EVENT_BROKER_PROVIDER !== "rabbitmq") {
    throw new Error("Guardrail violation: EVENT_BROKER_PROVIDER must be kafka or rabbitmq.");
  }
}

const publisherMap = new Map<EventBrokerProvider, EventBrokerPublisher>();

function ensurePublisher(provider: EventBrokerProvider): EventBrokerPublisher {
  const existing = publisherMap.get(provider);
  if (existing) return existing;
  const created = provider === "rabbitmq"
    ? new RabbitMqEventBrokerPublisher()
    : new KafkaEventBrokerPublisher();
  publisherMap.set(provider, created);
  return created;
}

export function getEventBrokerPublisherForTopic(topicRaw: string): {
  publisher: EventBrokerPublisher;
  decision: EventBrokerRoutingDecision;
} {
  const decision = evaluateRoutingDecision(topicRaw);
  if (decision.warning) {
    logger.warn(
      {
        topic: decision.topic,
        selectedProvider: decision.selectedProvider,
        recommendedProvider: decision.recommendedProvider,
        reason: decision.reason,
      },
      "event_broker_routing_guardrail_warning",
    );
  }
  return {
    publisher: ensurePublisher(decision.selectedProvider),
    decision,
  };
}

export function getEventBrokerPublisher(): EventBrokerPublisher {
  const provider = env.EVENT_BROKER_PROVIDER === "rabbitmq" ? "rabbitmq" : "kafka";
  return ensurePublisher(provider);
}

export async function closeAllEventBrokerPublishers() {
  const list = [...publisherMap.values()];
  publisherMap.clear();
  for (const publisher of list) {
    await publisher.close();
  }
}
