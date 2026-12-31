import { env } from "../../config/env.js";

export interface KafkaEventConsumerAdapterOptions {
  brokers?: string[];
  clientId?: string;
  requestTimeoutMs?: number;
  moduleLoader?: () => Promise<any>;
}

export interface KafkaRawPublishInput {
  topic: string;
  key: string;
  payload: unknown;
  headers?: Record<string, string>;
}

export interface KafkaConsumedMessageContext {
  topic: string;
  partition: number;
  offset: string;
  key: string;
  rawValue: string;
  payload: unknown;
  headers: Record<string, string>;
  commit: () => Promise<void>;
}

export interface KafkaConsumeSingleInput<TResult> {
  topic: string;
  groupId: string;
  fromBeginning?: boolean;
  timeoutMs?: number;
  match?: (ctx: KafkaConsumedMessageContext) => boolean;
  onMessage: (ctx: KafkaConsumedMessageContext) => Promise<TResult>;
}

export interface KafkaConsumeSingleOutput<TResult> {
  topic: string;
  partition: number;
  offset: string;
  result: TResult;
}

function normalizeBrokers(explicit?: string[]): string[] {
  const source = explicit ?? String(env.KAFKA_BROKERS_CSV || "").split(",");
  const brokers = source.map((entry) => String(entry || "").trim()).filter(Boolean);
  if (!brokers.length) {
    throw new Error("KAFKA_BROKERS_CSV is required for KafkaEventConsumerAdapter.");
  }
  return brokers;
}

function parseHeaders(rawHeaders: Record<string, unknown> | undefined): Record<string, string> {
  if (!rawHeaders || typeof rawHeaders !== "object") return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value == null) continue;
    result[key] = Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
  }
  return result;
}

function parseJsonValue(rawValue: string): unknown {
  try {
    return JSON.parse(rawValue);
  } catch {
    return rawValue;
  }
}

/**
 * Infrastructure adapter around KafkaJS for explicit topic management,
 * manual-offset-commit consumption, and consumer group offset inspection.
 */
export class KafkaEventConsumerAdapter {
  private readonly brokers: string[];
  private readonly clientId: string;
  private readonly requestTimeoutMs: number;
  private readonly moduleLoader: () => Promise<any>;

  constructor(options: KafkaEventConsumerAdapterOptions = {}) {
    this.brokers = normalizeBrokers(options.brokers);
    this.clientId = String(options.clientId || env.KAFKA_CLIENT_ID || "daily-ev-news-agent-consumer").trim();
    this.requestTimeoutMs = Math.max(1_000, Math.min(30_000, Math.floor(options.requestTimeoutMs ?? 10_000)));
    this.moduleLoader = options.moduleLoader ?? (() => import("kafkajs"));
  }

  private async createClient(): Promise<{ kafka: any; moduleRef: any }> {
    const moduleRef = await this.moduleLoader();
    const Kafka = (moduleRef as any).Kafka;
    if (!Kafka) {
      throw new Error("KafkaJS module is unavailable.");
    }
    const kafka = new Kafka({
      clientId: this.clientId,
      brokers: this.brokers,
      connectionTimeout: this.requestTimeoutMs,
      authenticationTimeout: this.requestTimeoutMs,
      requestTimeout: this.requestTimeoutMs,
    });
    return { kafka, moduleRef };
  }

  async ensureTopic(topicRaw: string, numPartitions = 1, replicationFactor = 1): Promise<void> {
    const topic = String(topicRaw || "").trim();
    if (!topic) {
      throw new Error("topic is required for ensureTopic.");
    }
    const { kafka } = await this.createClient();
    const admin = kafka.admin();
    await admin.connect();
    try {
      await admin.createTopics({
        waitForLeaders: true,
        topics: [{ topic, numPartitions, replicationFactor }],
      });
    } finally {
      await admin.disconnect().catch(() => undefined);
    }
  }

  async publishRaw(input: KafkaRawPublishInput): Promise<string> {
    const topic = String(input.topic || "").trim();
    if (!topic) {
      throw new Error("topic is required for publishRaw.");
    }
    const { kafka, moduleRef } = await this.createClient();
    const legacyPartitioner = (moduleRef as any).Partitioners?.LegacyPartitioner;
    const producer = kafka.producer({
      idempotent: true,
      allowAutoTopicCreation: false,
      ...(legacyPartitioner ? { createPartitioner: legacyPartitioner } : {}),
    });
    await producer.connect();
    try {
      const metadata = await producer.send({
        topic,
        acks: -1,
        messages: [
          {
            key: String(input.key || "default"),
            value: JSON.stringify(input.payload ?? null),
            headers: input.headers ?? {},
          },
        ],
      });
      const first = Array.isArray(metadata) ? metadata[0] : null;
      return String(first?.baseOffset ?? "0");
    } finally {
      await producer.disconnect().catch(() => undefined);
    }
  }

  async fetchCommittedOffset(input: {
    topic: string;
    groupId: string;
    partition?: number;
  }): Promise<string | null> {
    const topic = String(input.topic || "").trim();
    const groupId = String(input.groupId || "").trim();
    const partition = input.partition ?? 0;
    const { kafka } = await this.createClient();
    const admin = kafka.admin();
    await admin.connect();
    try {
      const response = await admin.fetchOffsets({ groupId, topics: [topic] });
      if (!Array.isArray(response) || response.length === 0) return null;

      const first = response[0] as Record<string, unknown>;
      const partitions: Array<{ partition: number; offset: string }> = Array.isArray(first?.partitions)
        ? (first.partitions as Array<{ partition: number; offset: string }>)
        : (response as Array<{ partition: number; offset: string }>);

      const entry = partitions.find((item) => Number(item.partition) === partition);
      if (!entry || entry.offset == null) return null;
      const offsetText = String(entry.offset).trim();
      if (!offsetText || offsetText === "-1") return null;
      return offsetText;
    } finally {
      await admin.disconnect().catch(() => undefined);
    }
  }

  async consumeSingleMessage<TResult>(
    input: KafkaConsumeSingleInput<TResult>,
  ): Promise<KafkaConsumeSingleOutput<TResult>> {
    const topic = String(input.topic || "").trim();
    const groupId = String(input.groupId || "").trim();
    if (!topic || !groupId) {
      throw new Error("topic and groupId are required for consumeSingleMessage.");
    }
    const timeoutMs = Math.max(1_000, Math.floor(input.timeoutMs ?? 15_000));
    const { kafka } = await this.createClient();
    const consumer = kafka.consumer({
      groupId,
      sessionTimeout: Math.min(timeoutMs, 10_000),
      heartbeatInterval: 1_000,
      rebalanceTimeout: Math.min(timeoutMs, 10_000),
      retry: { initialRetryTime: 100, retries: 1 },
    });

    await consumer.connect();
    let handled = false;
    let timer: NodeJS.Timeout | null = null;

    try {
      await consumer.subscribe({
        topic,
        fromBeginning: input.fromBeginning ?? true,
      });

      const outcome = await new Promise<KafkaConsumeSingleOutput<TResult>>((resolve, reject) => {
        const settle = (fn: () => void) => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          fn();
        };

        timer = setTimeout(() => {
          if (handled) return;
          handled = true;
          reject(new Error(`Timed out waiting for Kafka message on topic '${topic}' (group '${groupId}') after ${timeoutMs}ms.`));
        }, timeoutMs);
        timer.unref?.();

        consumer
          .run({
            autoCommit: false,
            eachMessage: async ({ topic: msgTopic, partition, message }: any) => {
              if (handled) return;
              const offset = String(message.offset ?? "0");
              const rawValue = message.value ? message.value.toString("utf8") : "";
              const key = message.key ? message.key.toString("utf8") : "";
              const headers = parseHeaders(message.headers);
              const payload = parseJsonValue(rawValue);
              const nextOffset = String(BigInt(offset) + 1n);

              const commit = async () => {
                await consumer.commitOffsets([{ topic: msgTopic, partition, offset: nextOffset }]);
              };

              const messageContext: KafkaConsumedMessageContext = {
                topic: msgTopic,
                partition,
                offset,
                key,
                rawValue,
                payload,
                headers,
                commit,
              };

              if (input.match && !input.match(messageContext)) {
                await commit();
                return;
              }

              handled = true;

              try {
                const result = await input.onMessage(messageContext);
                if (typeof consumer.pause === "function") {
                  consumer.pause([{ topic: msgTopic }]);
                }
                settle(() => resolve({ topic: msgTopic, partition, offset, result }));
              } catch (error) {
                if (typeof consumer.pause === "function") {
                  consumer.pause([{ topic: msgTopic }]);
                }
                settle(() => reject(error));
              }
            },
          })
          .catch((error: unknown) => {
            if (!handled) {
              handled = true;
              settle(() => reject(error));
            }
          });
      });

      return outcome;
    } finally {
      if (timer) clearTimeout(timer);
      if (typeof consumer.stop === "function") {
        await consumer.stop().catch(() => undefined);
      }
      await consumer.disconnect().catch(() => undefined);
    }
  }
}
