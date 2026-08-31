import { Counter, Gauge, Histogram } from "prom-client";
import { metricsRegistry } from "./metricsRegistry.js";

const MONGO_COMMANDS = ["find", "aggregate", "count", "distinct", "getmore", "other"] as const;
const OUTBOX_CHANNELS = ["event", "catalog_projection", "catalog_broker"] as const;
const OUTBOX_STATUSES = ["pending", "processing", "dispatched", "failed", "dead"] as const;
const DEAD_LETTER_STATUSES = ["dead", "requeued", "resolved"] as const;

type OutboxChannel = (typeof OUTBOX_CHANNELS)[number];
type OutboxStatus = (typeof OUTBOX_STATUSES)[number];
type DeadLetterStatus = (typeof DEAD_LETTER_STATUSES)[number];

const mongoCommandDuration = new Histogram({
  name: "daily_ev_news_mongodb_command_duration_seconds",
  help: "MongoDB command latency with bounded command and outcome labels; command payloads are never observed.",
  labelNames: ["command", "outcome"] as const,
  buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [metricsRegistry],
});

const mongoPoolConnections = new Gauge({
  name: "daily_ev_news_mongodb_pool_connections",
  help: "MongoDB driver connection-pool connections by bounded state.",
  labelNames: ["state"] as const,
  registers: [metricsRegistry],
});

const mongoPoolWaitQueue = new Gauge({
  name: "daily_ev_news_mongodb_pool_wait_queue",
  help: "MongoDB operations currently waiting to check out a connection.",
  registers: [metricsRegistry],
});

const mongoPoolCheckoutFailures = new Counter({
  name: "daily_ev_news_mongodb_pool_checkout_failures_total",
  help: "MongoDB connection checkout failures with no raw driver reason label.",
  registers: [metricsRegistry],
});

const mongoTransactions = new Counter({
  name: "daily_ev_news_mongodb_transactions_total",
  help: "Authoritative MongoDB transaction outcomes.",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry],
});

const mongoWorkingSetRatio = new Gauge({
  name: "daily_ev_news_mongodb_wiredtiger_cache_usage_ratio",
  help: "WiredTiger bytes currently in cache divided by maximum configured cache bytes.",
  registers: [metricsRegistry],
});

const mongoReplicationLag = new Gauge({
  name: "daily_ev_news_mongodb_replication_lag_seconds",
  help: "Maximum observed data-bearing secondary optime lag behind the primary.",
  registers: [metricsRegistry],
});

const mongoSecondaries = new Gauge({
  name: "daily_ev_news_mongodb_secondary_members",
  help: "Number of data-bearing replica-set members observed in SECONDARY state.",
  registers: [metricsRegistry],
});

const outboxEvents = new Gauge({
  name: "daily_ev_news_outbox_events",
  help: "Authoritative outbox rows by bounded delivery channel and status.",
  labelNames: ["channel", "status"] as const,
  registers: [metricsRegistry],
});

const outboxOldestUndeliveredAge = new Gauge({
  name: "daily_ev_news_outbox_oldest_undelivered_age_seconds",
  help: "Age of the oldest pending, processing, or failed outbox row by bounded delivery channel.",
  labelNames: ["channel"] as const,
  registers: [metricsRegistry],
});

const deadLetters = new Gauge({
  name: "daily_ev_news_dead_letters",
  help: "Authoritative event dead-letter records by bounded lifecycle status.",
  labelNames: ["status"] as const,
  registers: [metricsRegistry],
});

const reliabilityCollectorUp = new Gauge({
  name: "daily_ev_news_reliability_collector_up",
  help: "Whether the last bounded reliability collection completed by collector.",
  labelNames: ["collector"] as const,
  registers: [metricsRegistry],
});

function bounded<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  const normalized = String(value ?? "").trim().toLowerCase() as T;
  return allowed.includes(normalized) ? normalized : fallback;
}

function nonNegative(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

export function observeMongoCommand(args: {
  commandName: unknown;
  outcome: "success" | "failed";
  durationMs: unknown;
}): void {
  const command = bounded(args.commandName, MONGO_COMMANDS, "other");
  mongoCommandDuration.observe({ command, outcome: args.outcome }, nonNegative(args.durationMs) / 1000);
}

export function setMongoPoolTelemetry(args: {
  checkedOut: unknown;
  maxConnections: unknown;
  waitQueue: unknown;
}): void {
  mongoPoolConnections.set({ state: "checked_out" }, nonNegative(args.checkedOut));
  mongoPoolConnections.set({ state: "max" }, Math.max(1, nonNegative(args.maxConnections)));
  mongoPoolWaitQueue.set(nonNegative(args.waitQueue));
}

export function observeMongoPoolCheckoutFailure(): void {
  mongoPoolCheckoutFailures.inc();
}

export function observeMongoTransaction(outcome: "committed" | "aborted"): void {
  mongoTransactions.inc({ outcome });
}

export function setMongoWorkingSetUsage(ratio: unknown): void {
  mongoWorkingSetRatio.set(Math.min(1, nonNegative(ratio)));
}

export function setMongoReplication(args: { lagSeconds: unknown; secondaries: unknown }): void {
  mongoReplicationLag.set(nonNegative(args.lagSeconds));
  mongoSecondaries.set(nonNegative(args.secondaries));
}

export function setOutboxTelemetry(
  channelRaw: OutboxChannel,
  counts: Partial<Record<OutboxStatus, number>>,
  oldestUndeliveredAgeSeconds: unknown,
): void {
  const channel = bounded(channelRaw, OUTBOX_CHANNELS, "event");
  for (const status of OUTBOX_STATUSES) {
    outboxEvents.set({ channel, status }, nonNegative(counts[status]));
  }
  outboxOldestUndeliveredAge.set({ channel }, nonNegative(oldestUndeliveredAgeSeconds));
}

export function setDeadLetterTelemetry(counts: Partial<Record<DeadLetterStatus, number>>): void {
  for (const status of DEAD_LETTER_STATUSES) {
    deadLetters.set({ status }, nonNegative(counts[status]));
  }
}

export function setReliabilityCollectorStatus(
  collector: "mongodb_working_set" | "mongodb_replication" | "delivery",
  up: boolean,
): void {
  reliabilityCollectorUp.set({ collector }, up ? 1 : 0);
}
