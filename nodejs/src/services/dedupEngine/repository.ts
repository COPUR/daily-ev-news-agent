import { DedupRunModel } from "../../infrastructure/mongodb/models.js";
import type { Candidate, Cluster } from "./domain.js";
import type {
  DedupEngineRunSummary,
  DedupEngineStats,
  DedupEventTopic,
  DedupRunCollectionItem,
  DedupSchemaDescriptor,
} from "./types.js";

function asDate(value: string): Date {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid dedup timestamp: ${value}`);
  return parsed;
}

function toRun(value: unknown): DedupRunCollectionItem {
  const row = value as Record<string, any>;
  return {
    runId: String(row.runId), status: row.status, trigger: row.trigger, days: Number(row.days),
    cutoffIso: (row.cutoffAt as Date).toISOString(), startedAt: (row.startedAt as Date).toISOString(),
    finishedAt: (row.finishedAt as Date).toISOString(), candidateCount: Number(row.candidateCount),
    clusterCount: Number(row.clusterCount), duplicatesCount: Number(row.duplicatesCount),
    error: row.error == null ? null : String(row.error),
    createdAt: (row.createdAt as Date).toISOString(), updatedAt: (row.updatedAt as Date).toISOString(),
  };
}

export class DedupEngineMongoRepository {
  getSchemaDescriptor(): DedupSchemaDescriptor {
    return {
      schemaVersion: 2,
      schemaName: "dedup_engine/v2",
      modelingStrategy: "aggregate-document",
      collections: [{
        name: "dedup_runs",
        purpose: "Bounded execution aggregates with compact candidate fingerprints, clusters, membership, and event evidence.",
        primaryKey: "runId",
        foreignKeys: [],
      }],
    };
  }

  async getStats(): Promise<DedupEngineStats> {
    const rows = await DedupRunModel.aggregate<{
      runCount: number; candidateFingerprintCount: number; clusterCount: number; clusterMemberCount: number; eventCount: number; updatedAt: Date;
    }>([
      { $project: { candidateCount: { $size: "$candidates" }, clusterCount: { $size: "$clusters" },
        clusterMemberCount: { $sum: { $map: { input: "$clusters", as: "cluster", in: { $size: "$$cluster.memberArticleIds" } } } },
        eventCount: { $size: "$events" }, updatedAt: 1 } },
      { $group: { _id: null, runCount: { $sum: 1 }, candidateFingerprintCount: { $sum: "$candidateCount" },
        clusterCount: { $sum: "$clusterCount" }, clusterMemberCount: { $sum: "$clusterMemberCount" },
        eventCount: { $sum: "$eventCount" }, updatedAt: { $max: "$updatedAt" } } },
    ]);
    const stats = rows[0];
    return {
      storageCollection: "dedup_runs", runCount: stats?.runCount ?? 0,
      candidateFingerprintCount: stats?.candidateFingerprintCount ?? 0, clusterCount: stats?.clusterCount ?? 0,
      clusterMemberCount: stats?.clusterMemberCount ?? 0, eventCount: stats?.eventCount ?? 0,
      updatedAt: (stats?.updatedAt ?? new Date(0)).toISOString(),
    };
  }

  async getLatestRun(): Promise<DedupRunCollectionItem | null> {
    const row = await DedupRunModel.findOne({}).sort({ finishedAt: -1, runId: 1 }).lean();
    return row ? toRun(row) : null;
  }

  async persistRun(input: {
    summary: DedupEngineRunSummary;
    candidates: Candidate[];
    clusters: Cluster[];
    events: Array<{
      id?: string; eventId?: string; idempotencyKey?: string; topic: DedupEventTopic;
      aggregateId?: string; correlationId?: string; schemaVersion?: number; aggregateVersion?: number | null;
      version?: number; payload: Record<string, unknown>;
      occurredAt?: string; publishedAt?: string;
    }>;
  }): Promise<DedupRunCollectionItem> {
    const runId = String(input.summary.runId || "").trim();
    if (!runId) throw new Error("runId is required.");
    const now = new Date();
    const row = await DedupRunModel.findOneAndUpdate(
      { runId },
      { $set: {
        status: input.summary.status, trigger: input.summary.trigger, days: input.summary.days,
        cutoffAt: asDate(input.summary.cutoffIso), startedAt: asDate(input.summary.startedAt),
        finishedAt: asDate(input.summary.finishedAt), candidateCount: input.summary.candidateCount,
        clusterCount: input.summary.clusterCount, duplicatesCount: input.summary.duplicatesCount,
        error: input.summary.error,
        candidates: input.candidates.map((candidate) => ({
          articleId: candidate.id, normalizedUrl: candidate.normalizedUrl, title: candidate.title,
          contentHash: candidate.simhash.toString(), publishedAt: candidate.publishedAt,
          simhashHex: candidate.simhash.toString(16).padStart(16, "0"), embeddingDim: candidate.embedding.length,
        })),
        clusters: input.clusters.map((cluster, index) => ({
          clusterIndex: index + 1, primaryArticleId: cluster.primaryId, memberArticleIds: cluster.members,
          methodSummary: [...new Set(cluster.reasons)].join(", "),
        })),
        events: input.events.map((event, index) => {
          const eventId = String(event.eventId || event.id || `${runId}_event_${index + 1}`);
          const schemaVersion = Math.max(1, Number(event.schemaVersion ?? event.version ?? 1));
          const aggregateVersion =
            event.aggregateVersion === undefined || event.aggregateVersion === null
              ? null
              : Math.max(1, Number(event.aggregateVersion));
          return {
            eventId, idempotencyKey: String(event.idempotencyKey || eventId), topic: event.topic,
            aggregateId: String(event.aggregateId || runId), correlationId: String(event.correlationId || event.aggregateId || runId),
            schemaVersion, aggregateVersion, version: Math.max(1, Number(event.version ?? schemaVersion)),
            payload: event.payload || {},
            occurredAt: asDate(String(event.occurredAt || event.publishedAt || now.toISOString())),
          };
        }),
      }, $setOnInsert: { runId } },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
    ).lean();
    return toRun(row);
  }
}
