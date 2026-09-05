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
  /** Performs a bounded, broker-observed health probe instead of trusting cached client state. */
  checkReadiness(): Promise<void>;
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

function boundedBrokerOperationTimeoutMs(): number {
  const configuredSeconds = Number(env.REQUEST_TIMEOUT_SECONDS);
  const configuredMs = Number.isFinite(configuredSeconds) && configuredSeconds > 0
    ? configuredSeconds * 1_000
    : 10_000;
  return Math.max(1_000, Math.min(configuredMs, 10_000));
}

async function withBrokerOperationDeadline<T>(
  operation: Promise<T>,
  timeoutMessage: string,
  onTimeout?: () => void,
): Promise<T> {
  const timeoutMs = boundedBrokerOperationTimeoutMs();
  let timer: NodeJS.Timeout | null = null;
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (error: unknown, value?: T) => {
        if (settled) return;
        settled = true;
        if (error !== undefined) reject(error);
        else resolve(value as T);
      };
      operation.then(
        (value) => finish(undefined, value),
        (error) => finish(error),
      );
      timer = setTimeout(() => {
        finish(new Error(timeoutMessage));
        try { onTimeout?.(); } catch { /* timeout cleanup is best effort */ }
      }, timeoutMs);
      timer.unref?.();
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function boundedBestEffortBrokerCleanup(
  operation: (() => unknown) | null,
  timeoutMessage: string,
): Promise<void> {
  if (!operation) return;
  try {
    await withBrokerOperationDeadline(
      Promise.resolve().then(operation),
      timeoutMessage,
    );
  } catch {
    // Cleanup must not extend shutdown past the broker-operation deadline.
  }
}

async function closeRabbitMqResources(connection: any | null, channel: any | null): Promise<void> {
  await Promise.all([
    boundedBestEffortBrokerCleanup(
      channel && typeof channel.close === "function" ? () => channel.close() : null,
      "RabbitMQ channel cleanup deadline exceeded.",
    ),
    boundedBestEffortBrokerCleanup(
      connection && typeof connection.close === "function" ? () => connection.close() : null,
      "RabbitMQ connection cleanup deadline exceeded.",
    ),
  ]);
}

async function waitForRabbitMqDrain(channel: any, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      channel.off?.("drain", onDrain);
      channel.off?.("error", onError);
      channel.off?.("close", onClose);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onDrain = () => finish();
    const onError = (error: Error) => finish(
      error instanceof Error ? error : new Error("RabbitMQ channel failed while waiting for publisher backpressure."),
    );
    const onClose = () => finish(new Error("RabbitMQ channel closed while waiting for publisher backpressure."));

    channel.once("drain", onDrain);
    channel.once("error", onError);
    channel.once("close", onClose);
    timer = setTimeout(
      () => finish(new Error("RabbitMQ publisher backpressure deadline exceeded.")),
      timeoutMs,
    );
  });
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
  private kafkaClient: any | null = null;
  private producer: any | null = null;
  private admin: any | null = null;
  private pendingAdmin: any | null = null;
  private connected = false;
  private connectPromise: Promise<void> | null = null;
  private readinessProbePromise: Promise<void> | null = null;
  private readinessProbeTarget: { client: any | null; admin: any | null; retired: boolean } | null = null;
  private closePromise: Promise<void> | null = null;
  private lifecycleVersion = 0;
  private closing = false;

  constructor(private readonly moduleLoader: () => Promise<any> = () => import("kafkajs")) {}

  async connect(): Promise<void> {
    if (this.connected && this.producer) return;
    if (this.closing) throw new Error("Kafka publisher is closing.");
    if (this.connectPromise) return this.connectPromise;

    const version = this.lifecycleVersion;
    const attempt = this.establishConnection(version);
    this.connectPromise = attempt;
    try {
      await attempt;
    } finally {
      if (this.connectPromise === attempt) this.connectPromise = null;
    }
  }

  private async establishConnection(version: number): Promise<void> {
    const staleAdmin = this.admin;
    const stalePendingAdmin = this.pendingAdmin;
    const staleProducer = this.producer;
    this.kafkaClient = null;
    this.admin = null;
    this.pendingAdmin = null;
    this.producer = null;
    this.connected = false;
    if (stalePendingAdmin && stalePendingAdmin !== staleAdmin) {
      try { await stalePendingAdmin.disconnect(); } catch { /* setup did not complete */ }
    }
    if (staleAdmin) {
      try { await staleAdmin.disconnect(); } catch { /* already disconnected */ }
    }
    if (staleProducer) {
      try { await staleProducer.disconnect(); } catch { /* already disconnected */ }
    }

    const moduleRef = await this.moduleLoader();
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
    const connectTimeoutMs = boundedBrokerOperationTimeoutMs();
    const kafka = new Kafka({
      clientId,
      brokers,
      connectionTimeout: connectTimeoutMs,
      authenticationTimeout: connectTimeoutMs,
      requestTimeout: connectTimeoutMs,
    });
    const legacyPartitioner = (moduleRef as any).Partitioners?.LegacyPartitioner;
    const producerOptions = {
      idempotent: true,
      allowAutoTopicCreation: false,
      retry: { initialRetryTime: 300, retries: 8, maxRetryTime: 30_000 },
      ...(legacyPartitioner ? { createPartitioner: legacyPartitioner } : {}),
    };
    const producer = kafka.producer(producerOptions);
    let alive = true;
    const disconnectEvent = producer?.events?.DISCONNECT;
    if (disconnectEvent && typeof producer?.on === "function") {
      producer.on(disconnectEvent, () => {
        alive = false;
        if (this.producer === producer) this.connected = false;
      });
    }
    try {
      await producer.connect();
      if (!alive || this.closing || version !== this.lifecycleVersion) {
        throw new Error("Kafka connection closed or was superseded during setup.");
      }
    } catch (error) {
      try { await producer.disconnect(); } catch { /* connection setup did not complete */ }
      throw error;
    }
    this.kafkaClient = kafka;
    this.producer = producer;
    this.connected = true;
  }

  async checkReadiness(): Promise<void> {
    let probe = this.readinessProbePromise;
    let target = this.readinessProbeTarget;
    if (!probe) {
      const version = this.lifecycleVersion;
      target = { client: null as any | null, admin: null as any | null, retired: false };
      probe = this.probeKafka(version, target);
      this.readinessProbePromise = probe;
      this.readinessProbeTarget = target;
      void probe.then(
        () => {
          if (this.readinessProbePromise === probe) {
            this.readinessProbePromise = null;
            this.readinessProbeTarget = null;
          }
        },
        () => {
          if (this.readinessProbePromise === probe) {
            this.readinessProbePromise = null;
            this.readinessProbeTarget = null;
          }
        },
      );
    }
    if (!target) throw new Error("Kafka readiness probe target is unavailable.");
    await withBrokerOperationDeadline(
      probe,
      "Kafka readiness probe deadline exceeded.",
      () => {
        if (this.readinessProbePromise !== probe) return;
        target.retired = true;
        this.readinessProbePromise = null;
        this.readinessProbeTarget = null;
        if (target.client && this.kafkaClient === target.client) this.connected = false;
        if (target.admin) void target.admin.disconnect().catch(() => undefined);
      },
    );
  }

  private async probeKafka(
    version: number,
    target: { client: any | null; admin: any | null; retired: boolean },
  ): Promise<void> {
    try {
      await this.connect();
      if (target.retired || this.closing || version !== this.lifecycleVersion) {
        throw new Error("Kafka readiness probe was superseded.");
      }
      const kafka = this.kafkaClient;
      if (!kafka) throw new Error("Kafka client is not connected.");
      target.client = kafka;

      let admin = this.admin;
      if (!admin) {
        const candidate = kafka.admin({ retry: { initialRetryTime: 300, retries: 2, maxRetryTime: 2_000 } });
        target.admin = candidate;
        this.pendingAdmin = candidate;
        let alive = true;
        const disconnectEvent = candidate?.events?.DISCONNECT;
        if (disconnectEvent && typeof candidate?.on === "function") {
          candidate.on(disconnectEvent, () => {
            alive = false;
            if (this.admin === candidate) this.connected = false;
          });
        }
        try {
          await candidate.connect();
          if (!alive || target.retired || this.closing || version !== this.lifecycleVersion || this.kafkaClient !== kafka) {
            throw new Error("Kafka readiness client closed or was superseded during setup.");
          }
        } catch (error) {
          try { await candidate.disconnect(); } catch { /* readiness setup did not complete */ }
          throw error;
        } finally {
          if (this.pendingAdmin === candidate) this.pendingAdmin = null;
        }
        this.admin = candidate;
        admin = candidate;
      }
      target.admin = admin;

      const cluster = await admin.describeCluster();
      if (!Array.isArray(cluster?.brokers) || cluster.brokers.length === 0) {
        throw new Error("Kafka readiness probe returned no brokers.");
      }
      if (
        this.closing
        || target.retired
        || version !== this.lifecycleVersion
        || this.kafkaClient !== kafka
        || this.admin !== admin
      ) {
        throw new Error("Kafka readiness probe was superseded.");
      }
    } catch (error) {
      if (
        !target.retired
        && version === this.lifecycleVersion
        && (target.client ? this.kafkaClient === target.client : this.kafkaClient === null)
      ) {
        this.connected = false;
      }
      throw error;
    }
  }

  async publish(message: EventBrokerMessage): Promise<void> {
    await this.connect();
    const producer = this.producer;
    if (!producer) throw new Error("Kafka producer is not connected.");
    const topicPrefix = normalizeText(env.KAFKA_TOPIC_PREFIX);
    const topic = `${topicPrefix}${normalizeTopic(message.topic)}`;
    const key = normalizeKey(message.key);
    const headers = normalizeHeaders(message.headers);
    try {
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
    } catch (error) {
      if (this.producer === producer) this.connected = false;
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const closeAttempt = this.closePublisher();
    this.closePromise = closeAttempt;
    try {
      await closeAttempt;
    } finally {
      if (this.closePromise === closeAttempt) this.closePromise = null;
    }
  }

  private async closePublisher(): Promise<void> {
    this.closing = true;
    this.lifecycleVersion += 1;
    if (this.readinessProbeTarget) this.readinessProbeTarget.retired = true;
    this.readinessProbePromise = null;
    this.readinessProbeTarget = null;
    const pendingConnect = this.connectPromise;
    if (pendingConnect) {
      try { await pendingConnect; } catch { /* superseded connection closes itself */ }
    }
    const admin = this.admin;
    const pendingAdmin = this.pendingAdmin;
    const producer = this.producer;
    this.kafkaClient = null;
    this.admin = null;
    this.pendingAdmin = null;
    this.producer = null;
    this.connected = false;
    if (pendingAdmin && pendingAdmin !== admin) {
      try { await pendingAdmin.disconnect(); } catch { /* setup did not complete */ }
    }
    if (admin) {
      try { await admin.disconnect(); } catch { /* already disconnected */ }
    }
    if (producer) {
      try { await producer.disconnect(); } catch { /* already disconnected */ }
    }
    this.closing = false;
  }
}

export class RabbitMqEventBrokerPublisher implements EventBrokerPublisher {
  readonly provider: EventBrokerProvider = "rabbitmq";
  private connection: any | null = null;
  private channel: any | null = null;
  private connected = false;
  private connectPromise: Promise<void> | null = null;
  private readinessProbePromise: Promise<void> | null = null;
  private readinessProbeTarget: { connection: any | null; channel: any | null; retired: boolean } | null = null;
  private closePromise: Promise<void> | null = null;
  private lifecycleVersion = 0;
  private closing = false;

  constructor(private readonly moduleLoader: () => Promise<any> = () => import("amqplib")) {}

  private invalidate(connection: any, channel: any): void {
    if (this.connection === connection && this.channel === channel) this.connected = false;
  }

  async connect(): Promise<void> {
    if (this.connected && this.connection && this.channel) return;
    if (this.closing) throw new Error("RabbitMQ publisher is closing.");
    if (this.connectPromise) return this.connectPromise;

    const version = this.lifecycleVersion;
    const attempt = this.establishConnection(version);
    this.connectPromise = attempt;
    try {
      await attempt;
    } finally {
      if (this.connectPromise === attempt) this.connectPromise = null;
    }
  }

  private async establishConnection(version: number): Promise<void> {
    const staleChannel = this.channel;
    const staleConnection = this.connection;
    this.channel = null;
    this.connection = null;
    this.connected = false;
    await closeRabbitMqResources(staleConnection, staleChannel);

    const moduleRef = await this.moduleLoader();
    const connectFn = (moduleRef as any).connect;
    if (typeof connectFn !== "function") {
      throw new Error("amqplib module is unavailable. Install `amqplib`.");
    }
    const url = normalizeText(env.RABBITMQ_URL);
    if (!url) {
      throw new Error("RABBITMQ_URL is required for rabbitmq provider.");
    }
    const brokerUrl = new URL(url);
    if (env.NODE_ENV === "production" && brokerUrl.protocol !== "amqps:") {
      throw new Error("Production RabbitMQ transport requires amqps TLS.");
    }
    const exchange = normalizeText(env.RABBITMQ_EXCHANGE) || "eventing.topic";
    const connectTimeoutMs = boundedBrokerOperationTimeoutMs();
    let connectionTimedOut = false;
    const connectionAttempt = Promise.resolve().then(() => connectFn(
      url,
      brokerUrl.protocol === "amqps:" ? {
        rejectUnauthorized: true,
        servername: brokerUrl.hostname,
        timeout: connectTimeoutMs,
      } : { timeout: connectTimeoutMs },
    ));
    void connectionAttempt.then((lateConnection) => {
      if (connectionTimedOut) void closeRabbitMqResources(lateConnection, null);
    }, () => undefined);
    const connection = await withBrokerOperationDeadline(
      connectionAttempt,
      "RabbitMQ connection setup deadline exceeded.",
      () => { connectionTimedOut = true; },
    );
    let channel: any | null = null;
    try {
      if (this.closing || version !== this.lifecycleVersion) {
        throw new Error("RabbitMQ connection was superseded during setup.");
      }
      let channelTimedOut = false;
      const channelAttempt = Promise.resolve().then(() => connection.createConfirmChannel());
      void channelAttempt.then((lateChannel) => {
        if (channelTimedOut) void closeRabbitMqResources(connection, lateChannel);
      }, () => undefined);
      channel = await withBrokerOperationDeadline(
        channelAttempt,
        "RabbitMQ confirm-channel setup deadline exceeded.",
        () => {
          channelTimedOut = true;
          void closeRabbitMqResources(connection, null);
        },
      );
      let alive = true;
      const invalidate = () => {
        alive = false;
        this.invalidate(connection, channel);
      };
      connection.on?.("error", invalidate);
      connection.on?.("close", invalidate);
      channel.on?.("error", invalidate);
      channel.on?.("close", invalidate);
      await withBrokerOperationDeadline(
        Promise.resolve().then(() => channel.assertExchange(exchange, "topic", { durable: true })),
        "RabbitMQ exchange setup deadline exceeded.",
        () => { void closeRabbitMqResources(connection, channel); },
      );
      if (!alive || this.closing || version !== this.lifecycleVersion) {
        throw new Error("RabbitMQ connection was closed or superseded during setup.");
      }
    } catch (error) {
      await closeRabbitMqResources(connection, channel);
      throw error;
    }
    this.connection = connection;
    this.channel = channel;
    this.connected = true;
  }

  async checkReadiness(): Promise<void> {
    let probe = this.readinessProbePromise;
    let target = this.readinessProbeTarget;
    if (!probe) {
      const version = this.lifecycleVersion;
      target = { connection: null as any | null, channel: null as any | null, retired: false };
      probe = this.probeRabbitMq(version, target);
      this.readinessProbePromise = probe;
      this.readinessProbeTarget = target;
      void probe.then(
        () => {
          if (this.readinessProbePromise === probe) {
            this.readinessProbePromise = null;
            this.readinessProbeTarget = null;
          }
        },
        () => {
          if (this.readinessProbePromise === probe) {
            this.readinessProbePromise = null;
            this.readinessProbeTarget = null;
          }
        },
      );
    }
    if (!target) throw new Error("RabbitMQ readiness probe target is unavailable.");
    await withBrokerOperationDeadline(
      probe,
      "RabbitMQ readiness probe deadline exceeded.",
      () => {
        if (this.readinessProbePromise !== probe) return;
        target.retired = true;
        this.readinessProbePromise = null;
        this.readinessProbeTarget = null;
        const connection = target.connection;
        const channel = target.channel;
        if (!connection && !channel) return;
        this.invalidate(connection, channel);
        void closeRabbitMqResources(connection, channel);
      },
    );
  }

  private async probeRabbitMq(
    version: number,
    target: { connection: any | null; channel: any | null; retired: boolean },
  ): Promise<void> {
    await this.connect();
    if (target.retired) throw new Error("RabbitMQ readiness probe was superseded.");
    const connection = this.connection;
    const channel = this.channel;
    if (!connection || !channel) throw new Error("RabbitMQ channel is not connected.");
    target.connection = connection;
    target.channel = channel;
    try {
      const exchange = normalizeText(env.RABBITMQ_EXCHANGE) || "eventing.topic";
      await channel.checkExchange(exchange);
      if (
        this.closing
        || target.retired
        || version !== this.lifecycleVersion
        || this.connection !== connection
        || this.channel !== channel
      ) {
        throw new Error("RabbitMQ readiness probe was superseded.");
      }
    } catch (error) {
      if (!target.retired) this.invalidate(connection, channel);
      throw error;
    }
  }

  async publish(message: EventBrokerMessage): Promise<void> {
    await this.connect();
    const connection = this.connection;
    const channel = this.channel;
    if (!connection || !channel) throw new Error("RabbitMQ channel is not connected.");
    const exchange = normalizeText(env.RABBITMQ_EXCHANGE) || "eventing.topic";
    const prefix = normalizeText(env.RABBITMQ_ROUTING_PREFIX);
    const routingKey = `${prefix}${normalizeTopic(message.topic)}`;
    const headers = normalizeHeaders(message.headers);
    const body = Buffer.from(payloadToJson(message.payload), "utf-8");
    try {
      const accepted = channel.publish(exchange, routingKey, body, {
        contentType: "application/json",
        persistent: true,
        headers,
      });
      if (!accepted) {
        await waitForRabbitMqDrain(channel, boundedBrokerOperationTimeoutMs());
      }
      await withBrokerOperationDeadline(
        Promise.resolve().then(() => channel.waitForConfirms()),
        "RabbitMQ publisher confirm deadline exceeded.",
        () => {
          this.invalidate(connection, channel);
          void closeRabbitMqResources(connection, channel);
        },
      );
    } catch (error) {
      this.invalidate(connection, channel);
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const closeAttempt = this.closePublisher();
    this.closePromise = closeAttempt;
    try {
      await closeAttempt;
    } finally {
      if (this.closePromise === closeAttempt) this.closePromise = null;
    }
  }

  private async closePublisher(): Promise<void> {
    this.closing = true;
    this.lifecycleVersion += 1;
    if (this.readinessProbeTarget) this.readinessProbeTarget.retired = true;
    this.readinessProbePromise = null;
    this.readinessProbeTarget = null;
    const pendingConnect = this.connectPromise;
    if (this.connectPromise === pendingConnect) this.connectPromise = null;
    if (pendingConnect) {
      await boundedBestEffortBrokerCleanup(
        () => pendingConnect,
        "RabbitMQ pending connection shutdown deadline exceeded.",
      );
    }
    const channel = this.channel;
    const connection = this.connection;
    this.channel = null;
    this.connection = null;
    this.connected = false;
    await closeRabbitMqResources(connection, channel);
    this.closing = false;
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

function hasUniversalTopicOverride(patterns: readonly string[]): boolean {
  return patterns.some((pattern) => {
    const normalized = normalizeText(pattern);
    return Boolean(normalized) && normalized.replace(/\*/g, "") === "";
  });
}

/**
 * Returns every broker that the active routing policy can select for an
 * arbitrary future outbox event. A universal override makes the decision
 * single-provider; otherwise policy routing can select both task and stream
 * transports.
 */
export function getRequiredEventBrokerProviders(): EventBrokerProvider[] {
  const defaultProvider: EventBrokerProvider = env.EVENT_BROKER_PROVIDER === "rabbitmq" ? "rabbitmq" : "kafka";
  if (env.EVENT_BROKER_ROUTING_MODE !== "policy") return [defaultProvider];
  if (hasUniversalTopicOverride(env.EVENT_BROKER_RABBITMQ_TOPICS)) return ["rabbitmq"];
  if (hasUniversalTopicOverride(env.EVENT_BROKER_KAFKA_TOPICS)) {
    const hasRabbitMqOverride = env.EVENT_BROKER_RABBITMQ_TOPICS.some((pattern) => Boolean(normalizeText(pattern)));
    return hasRabbitMqOverride ? ["rabbitmq", "kafka"] : ["kafka"];
  }
  return ["kafka", "rabbitmq"];
}

export function getRequiredEventBrokerPublishers(): EventBrokerPublisher[] {
  return getRequiredEventBrokerProviders().map((provider) => ensurePublisher(provider));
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
