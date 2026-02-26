import fs from "node:fs";
import path from "node:path";
import { env } from "../../config/env.js";
import type { Candidate, Cluster } from "./domain.js";
import type {
  DedupCandidateFingerprintCollectionItem,
  DedupClusterCollectionItem,
  DedupClusterMemberCollectionItem,
  DedupEngineCollections,
  DedupEngineDatabase,
  DedupEngineRunSummary,
  DedupEngineStats,
  DedupEventCollectionItem,
  DedupEventTopic,
  DedupSchemaDescriptor,
  DedupRunCollectionItem,
} from "./types.js";

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeText(raw: unknown): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function safeArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function createDefaultCollections(): DedupEngineCollections {
  return {
    runRegistry: [],
    candidateFingerprints: [],
    clusters: [],
    clusterMembers: [],
    events: [],
  };
}

function createEmptyDatabase(): DedupEngineDatabase {
  const now = nowIso();
  return {
    schemaVersion: 1,
    schemaName: "dedup_engine/v1",
    normalizationModel: "3NF-inspired",
    createdAt: now,
    updatedAt: now,
    collections: createDefaultCollections(),
  };
}

function normalizeDatabase(raw: unknown): DedupEngineDatabase {
  if (!raw || typeof raw !== "object") {
    return createEmptyDatabase();
  }
  const parsed = raw as Record<string, unknown>;
  const collectionsRaw = parsed.collections && typeof parsed.collections === "object"
    ? (parsed.collections as Record<string, unknown>)
    : {};
  const now = nowIso();
  return {
    schemaVersion: 1,
    schemaName: "dedup_engine/v1",
    normalizationModel: "3NF-inspired",
    createdAt: normalizeText(String(parsed.createdAt || "")) || now,
    updatedAt: normalizeText(String(parsed.updatedAt || "")) || now,
    collections: {
      runRegistry: safeArray<DedupRunCollectionItem>(collectionsRaw.runRegistry),
      candidateFingerprints: safeArray<DedupCandidateFingerprintCollectionItem>(collectionsRaw.candidateFingerprints),
      clusters: safeArray<DedupClusterCollectionItem>(collectionsRaw.clusters),
      clusterMembers: safeArray<DedupClusterMemberCollectionItem>(collectionsRaw.clusterMembers),
      events: safeArray<DedupEventCollectionItem>(collectionsRaw.events).map((item) => {
        const eventId = normalizeText((item as any).eventId || (item as any).id);
        return {
          ...item,
          id: eventId || `${normalizeText((item as any).runId)}_event`,
          eventId: eventId || `${normalizeText((item as any).runId)}_event`,
          idempotencyKey: normalizeText((item as any).idempotencyKey || eventId || (item as any).id),
        };
      }),
    },
  };
}

export class DedupEngineNoSqlRepository {
  private readonly storagePath: string;

  constructor(filePath = env.DEDUP_ENGINE_NOSQL_PATH) {
    this.storagePath = path.resolve(filePath);
  }

  getStoragePath(): string {
    return this.storagePath;
  }

  getSchemaDescriptor(): DedupSchemaDescriptor {
    return {
      schemaVersion: 1,
      schemaName: "dedup_engine/v1",
      normalizationModel: "3NF-inspired",
      collections: [
        {
          name: "runRegistry",
          purpose: "Dedup run summaries and execution status.",
          primaryKey: "runId",
          foreignKeys: [],
        },
        {
          name: "candidateFingerprints",
          purpose: "Fingerprinted candidate rows per run.",
          primaryKey: "id",
          foreignKeys: ["runId -> runRegistry.runId"],
        },
        {
          name: "clusters",
          purpose: "Cluster headers per dedup run.",
          primaryKey: "id",
          foreignKeys: ["runId -> runRegistry.runId"],
        },
        {
          name: "clusterMembers",
          purpose: "Cluster membership rows and final dedup status.",
          primaryKey: "id",
          foreignKeys: ["clusterId -> clusters.id", "runId -> runRegistry.runId"],
        },
        {
          name: "events",
          purpose: "EDA event journal for dedup runs.",
          primaryKey: "id",
          foreignKeys: ["runId -> runRegistry.runId"],
        },
      ],
    };
  }

  private ensureStoreFile() {
    fs.mkdirSync(path.dirname(this.storagePath), { recursive: true });
    if (!fs.existsSync(this.storagePath)) {
      fs.writeFileSync(this.storagePath, JSON.stringify(createEmptyDatabase(), null, 2), "utf-8");
    }
  }

  private readDatabase(): DedupEngineDatabase {
    this.ensureStoreFile();
    try {
      const raw = fs.readFileSync(this.storagePath, "utf-8");
      return normalizeDatabase(JSON.parse(raw));
    } catch {
      return createEmptyDatabase();
    }
  }

  private writeDatabase(database: DedupEngineDatabase) {
    this.ensureStoreFile();
    const payload: DedupEngineDatabase = {
      ...database,
      updatedAt: nowIso(),
    };
    fs.writeFileSync(this.storagePath, JSON.stringify(payload, null, 2), "utf-8");
  }

  getStats(): DedupEngineStats {
    const db = this.readDatabase();
    return {
      storagePath: this.storagePath,
      runCount: db.collections.runRegistry.length,
      candidateFingerprintCount: db.collections.candidateFingerprints.length,
      clusterCount: db.collections.clusters.length,
      clusterMemberCount: db.collections.clusterMembers.length,
      eventCount: db.collections.events.length,
      updatedAt: db.updatedAt,
    };
  }

  getLatestRun(): DedupRunCollectionItem | null {
    const db = this.readDatabase();
    const latest = [...db.collections.runRegistry].sort((a, b) => {
      const right = Date.parse(String(b.finishedAt || b.createdAt || 0)) || 0;
      const left = Date.parse(String(a.finishedAt || a.createdAt || 0)) || 0;
      return right - left;
    })[0];
    return latest || null;
  }

  persistRun(input: {
    summary: DedupEngineRunSummary;
    candidates: Candidate[];
    clusters: Cluster[];
    events: Array<{
      id?: string;
      eventId?: string;
      idempotencyKey?: string;
      topic: DedupEventTopic;
      aggregateId?: string;
      correlationId?: string;
      version?: number;
      payload: Record<string, unknown>;
      occurredAt?: string;
      publishedAt?: string;
    }>;
  }): DedupRunCollectionItem {
    const db = this.readDatabase();
    const now = nowIso();
    const runId = normalizeText(input.summary.runId);
    if (!runId) {
      throw new Error("runId is required.");
    }

    const summary: DedupRunCollectionItem = {
      ...input.summary,
      runId,
      createdAt: now,
      updatedAt: now,
    };

    db.collections.runRegistry = db.collections.runRegistry.filter((item) => item.runId !== runId);
    db.collections.runRegistry.push(summary);

    db.collections.candidateFingerprints = db.collections.candidateFingerprints.filter((item) => item.runId !== runId);
    db.collections.clusters = db.collections.clusters.filter((item) => item.runId !== runId);
    db.collections.clusterMembers = db.collections.clusterMembers.filter((item) => item.runId !== runId);
    db.collections.events = db.collections.events.filter((item) => item.runId !== runId);

    for (const candidate of input.candidates) {
      db.collections.candidateFingerprints.push({
        id: `${runId}_article_${candidate.id}`,
        runId,
        articleId: candidate.id,
        normalizedUrl: candidate.normalizedUrl,
        title: candidate.title,
        contentHash: candidate.simhash.toString(),
        publishedAt: candidate.publishedAt ? new Date(candidate.publishedAt).toISOString() : null,
        simhashHex: candidate.simhash.toString(16).padStart(16, "0"),
        embeddingDim: candidate.embedding.length,
        createdAt: now,
      });
    }

    for (let index = 0; index < input.clusters.length; index += 1) {
      const cluster = input.clusters[index];
      const clusterId = `${runId}_cluster_${String(index + 1).padStart(3, "0")}`;
      db.collections.clusters.push({
        id: clusterId,
        runId,
        clusterIndex: index + 1,
        primaryArticleId: cluster.primaryId,
        methodSummary: [...new Set(cluster.reasons)].join(", "),
        createdAt: now,
      });
      for (const memberId of cluster.members) {
        db.collections.clusterMembers.push({
          id: `${clusterId}_article_${memberId}`,
          clusterId,
          runId,
          articleId: memberId,
          isPrimary: memberId === cluster.primaryId,
          statusAfterDedup: memberId === cluster.primaryId ? "new" : "duplicate",
          createdAt: now,
        });
      }
    }

    for (const event of input.events) {
      const eventId =
        normalizeText(event.eventId)
        || normalizeText(event.id)
        || `${runId}_event_${db.collections.events.length + 1}`;
      const aggregateId = normalizeText(event.aggregateId) || runId;
      const correlationId = normalizeText(event.correlationId) || aggregateId;
      const idempotencyKey = normalizeText((event as any).idempotencyKey) || eventId;
      const versionRaw = Number(event.version);
      const version = Number.isFinite(versionRaw) ? Math.max(1, Math.floor(versionRaw)) : 1;
      const occurredAt =
        normalizeText(event.occurredAt)
        || normalizeText(event.publishedAt)
        || now;
      db.collections.events.push({
        id: eventId,
        eventId,
        idempotencyKey,
        runId,
        topic: event.topic,
        aggregateId,
        correlationId,
        version,
        payload: event.payload || {},
        occurredAt,
        publishedAt: occurredAt,
      });
    }

    this.writeDatabase(db);
    return summary;
  }
}
