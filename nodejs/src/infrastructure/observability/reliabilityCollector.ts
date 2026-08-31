import mongoose from "mongoose";
import { env } from "../../config/env.js";
import {
  CatalogOutboxEventModel,
  EventDeadLetterModel,
  EventOutboxModel,
} from "../mongodb/models.js";
import { logger } from "../../utils/logger.js";
import {
  setDeadLetterTelemetry,
  setMongoReplication,
  setMongoWorkingSetUsage,
  setOutboxTelemetry,
  setReliabilityCollectorStatus,
} from "./reliabilityMetrics.js";

type Document = Record<string, any>;
type CollectorName = "mongodb_working_set" | "mongodb_replication" | "delivery";
type OutboxStatus = "pending" | "processing" | "dispatched" | "failed" | "dead";
type DeadLetterStatus = "dead" | "requeued" | "resolved";

const QUERY_TIMEOUT_MS = 5_000;
const OUTBOX_STATUSES: OutboxStatus[] = ["pending", "processing", "dispatched", "failed", "dead"];
const DEAD_LETTER_STATUSES: DeadLetterStatus[] = ["dead", "requeued", "resolved"];

let timer: NodeJS.Timeout | null = null;
let refreshing = false;
const lastCollectorState = new Map<CollectorName, boolean>();

function numberAt(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function dateMillis(value: unknown): number | null {
  const date = value instanceof Date ? value : new Date(String(value ?? ""));
  const milliseconds = date.getTime();
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

function safeFailure(error: unknown): { errorName: string; errorCode: string | null } {
  const candidate = error && typeof error === "object" ? error as { name?: unknown; code?: unknown } : {};
  return {
    errorName: String(candidate.name || "Error").slice(0, 80),
    errorCode: candidate.code == null ? null : String(candidate.code).slice(0, 40),
  };
}

function recordCollectorState(collector: CollectorName, up: boolean, error?: unknown): void {
  setReliabilityCollectorStatus(collector, up);
  const previous = lastCollectorState.get(collector);
  lastCollectorState.set(collector, up);
  if (previous === up) return;
  if (up) {
    if (previous === false) logger.info({ collector }, "reliability_collector_recovered");
    return;
  }
  logger.warn({ collector, ...safeFailure(error) }, "reliability_collector_failed");
}

export function wiredTigerCacheUsageRatio(serverStatus: Document): number {
  const cache = serverStatus?.wiredTiger?.cache as Document | undefined;
  const used = numberAt(cache?.["bytes currently in the cache"]);
  const maximum = numberAt(cache?.["maximum bytes configured"]);
  return maximum > 0 ? Math.min(1, used / maximum) : 0;
}

export function replicationLagSnapshot(replStatus: Document): { lagSeconds: number; secondaries: number } {
  const members = Array.isArray(replStatus?.members) ? replStatus.members as Document[] : [];
  const primary = members.find((member) => String(member.stateStr || "").toUpperCase() === "PRIMARY");
  const primaryMillis = dateMillis(primary?.optimeDate);
  const secondaries = members.filter((member) => String(member.stateStr || "").toUpperCase() === "SECONDARY");
  const lags = secondaries
    .map((member) => dateMillis(member.optimeDate))
    .filter((value): value is number => value != null && primaryMillis != null)
    .map((value) => Math.max(0, (primaryMillis! - value) / 1000));
  return { lagSeconds: lags.length > 0 ? Math.max(...lags) : 0, secondaries: secondaries.length };
}

async function countStatuses<T extends string>(
  allowed: readonly T[],
  count: (status: T) => Promise<number>,
): Promise<Partial<Record<T, number>>> {
  const counts: Partial<Record<T, number>> = {};
  const values = await Promise.all(allowed.map((status) => count(status)));
  for (let index = 0; index < allowed.length; index += 1) {
    counts[allowed[index]] = numberAt(values[index]);
  }
  return counts;
}

function oldestAgeSeconds(row: Document | null, now: Date): number {
  const createdAt = dateMillis(row?.createdAt);
  return createdAt == null ? 0 : Math.max(0, (now.getTime() - createdAt) / 1000);
}

async function collectWorkingSet(): Promise<void> {
  try {
    const admin = mongoose.connection.db?.admin();
    if (!admin) throw new Error("mongodb_admin_unavailable");
    const status = await admin.command({ serverStatus: 1 }, { timeoutMS: QUERY_TIMEOUT_MS });
    const maximum = numberAt(status?.wiredTiger?.cache?.["maximum bytes configured"]);
    if (maximum <= 0) throw new Error("wiredtiger_cache_metrics_unavailable");
    setMongoWorkingSetUsage(wiredTigerCacheUsageRatio(status));
    recordCollectorState("mongodb_working_set", true);
  } catch (error) {
    recordCollectorState("mongodb_working_set", false, error);
  }
}

async function collectReplicationLag(): Promise<void> {
  try {
    const admin = mongoose.connection.db?.admin();
    if (!admin) throw new Error("mongodb_admin_unavailable");
    const hello = await admin.command({ hello: 1 }, { timeoutMS: QUERY_TIMEOUT_MS });
    if (hello?.msg === "isdbgrid") throw new Error("replication_metrics_require_direct_member_endpoint");
    if (!hello?.setName) {
      setMongoReplication({ lagSeconds: 0, secondaries: 0 });
      recordCollectorState("mongodb_replication", true);
      return;
    }
    const replStatus = await admin.command({ replSetGetStatus: 1 }, { timeoutMS: QUERY_TIMEOUT_MS });
    setMongoReplication(replicationLagSnapshot(replStatus));
    recordCollectorState("mongodb_replication", true);
  } catch (error) {
    recordCollectorState("mongodb_replication", false, error);
  }
}

async function collectDelivery(): Promise<void> {
  try {
    const now = new Date();
    const active = ["pending", "processing", "failed"];
    const [eventCounts, eventOldest, deadLetterCounts, projectionCounts, projectionOldest, brokerCounts, brokerOldest] = await Promise.all([
      countStatuses(OUTBOX_STATUSES, (status) => EventOutboxModel.countDocuments({ status }).maxTimeMS(QUERY_TIMEOUT_MS)),
      EventOutboxModel.findOne({ status: { $in: active } }).sort({ createdAt: 1 }).select({ _id: 0, createdAt: 1 }).maxTimeMS(QUERY_TIMEOUT_MS).lean() as Promise<Document | null>,
      countStatuses(DEAD_LETTER_STATUSES, (status) => EventDeadLetterModel.countDocuments({ status }).maxTimeMS(QUERY_TIMEOUT_MS)),
      countStatuses(OUTBOX_STATUSES, (status) => CatalogOutboxEventModel.countDocuments({ "projection.status": status }).maxTimeMS(QUERY_TIMEOUT_MS)),
      CatalogOutboxEventModel.findOne({ "projection.status": { $in: active } }).sort({ createdAt: 1 }).select({ _id: 0, createdAt: 1 }).maxTimeMS(QUERY_TIMEOUT_MS).lean() as Promise<Document | null>,
      countStatuses(OUTBOX_STATUSES, (status) => CatalogOutboxEventModel.countDocuments({ "broker.status": status }).maxTimeMS(QUERY_TIMEOUT_MS)),
      CatalogOutboxEventModel.findOne({ "broker.status": { $in: active } }).sort({ createdAt: 1 }).select({ _id: 0, createdAt: 1 }).maxTimeMS(QUERY_TIMEOUT_MS).lean() as Promise<Document | null>,
    ]);
    setOutboxTelemetry("event", eventCounts, oldestAgeSeconds(eventOldest, now));
    setOutboxTelemetry("catalog_projection", projectionCounts, oldestAgeSeconds(projectionOldest, now));
    setOutboxTelemetry("catalog_broker", brokerCounts, oldestAgeSeconds(brokerOldest, now));
    setDeadLetterTelemetry(deadLetterCounts);
    recordCollectorState("delivery", true);
  } catch (error) {
    recordCollectorState("delivery", false, error);
  }
}

export async function refreshReliabilityMetrics(): Promise<void> {
  if (refreshing) return;
  refreshing = true;
  try {
    await Promise.all([collectWorkingSet(), collectReplicationLag(), collectDelivery()]);
  } finally {
    refreshing = false;
  }
}

export async function startReliabilityMetrics(): Promise<void> {
  if (timer) return;
  await refreshReliabilityMetrics();
  timer = setInterval(() => void refreshReliabilityMetrics(), env.MONGODB_OBSERVABILITY_POLL_INTERVAL_MS);
  timer.unref();
}

export function stopReliabilityMetrics(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
