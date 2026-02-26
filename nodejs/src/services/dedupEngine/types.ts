export type DedupRunStatus = "success" | "failed";

export type DedupEventTopic =
  | "dedup.run.requested"
  | "dedup.candidates.loaded"
  | "dedup.clustering.completed"
  | "dedup.persistence.completed"
  | "dedup.run.completed"
  | "dedup.run.failed";

export interface DedupRawArticle {
  id: number;
  normalizedUrl: string;
  title: string;
  content: string;
  publishedAt: Date | null;
}

export interface DedupEngineRunSummary {
  runId: string;
  status: DedupRunStatus;
  trigger: "pipeline" | "api" | "manual";
  days: number;
  cutoffIso: string;
  startedAt: string;
  finishedAt: string;
  candidateCount: number;
  clusterCount: number;
  duplicatesCount: number;
  error: string | null;
}

export interface DedupRunCollectionItem extends DedupEngineRunSummary {
  createdAt: string;
  updatedAt: string;
}

export interface DedupCandidateFingerprintCollectionItem {
  id: string;
  runId: string;
  articleId: number;
  normalizedUrl: string;
  title: string;
  contentHash: string;
  publishedAt: string | null;
  simhashHex: string;
  embeddingDim: number;
  createdAt: string;
}

export interface DedupClusterCollectionItem {
  id: string;
  runId: string;
  clusterIndex: number;
  primaryArticleId: number;
  methodSummary: string;
  createdAt: string;
}

export interface DedupClusterMemberCollectionItem {
  id: string;
  clusterId: string;
  runId: string;
  articleId: number;
  isPrimary: boolean;
  statusAfterDedup: "new" | "duplicate";
  createdAt: string;
}

export interface DedupEventCollectionItem {
  id: string;
  eventId: string;
  idempotencyKey: string;
  runId: string;
  topic: DedupEventTopic;
  aggregateId: string;
  correlationId: string;
  version: number;
  payload: Record<string, unknown>;
  occurredAt: string;
  publishedAt: string;
}

export interface DedupEngineCollections {
  runRegistry: DedupRunCollectionItem[];
  candidateFingerprints: DedupCandidateFingerprintCollectionItem[];
  clusters: DedupClusterCollectionItem[];
  clusterMembers: DedupClusterMemberCollectionItem[];
  events: DedupEventCollectionItem[];
}

export interface DedupEngineDatabase {
  schemaVersion: number;
  schemaName: "dedup_engine/v1";
  normalizationModel: "3NF-inspired";
  createdAt: string;
  updatedAt: string;
  collections: DedupEngineCollections;
}

export interface DedupEngineStats {
  storagePath: string;
  runCount: number;
  candidateFingerprintCount: number;
  clusterCount: number;
  clusterMemberCount: number;
  eventCount: number;
  updatedAt: string;
}

export interface DedupSchemaDescriptor {
  schemaVersion: number;
  schemaName: string;
  normalizationModel: string;
  collections: Array<{
    name: string;
    purpose: string;
    primaryKey: string;
    foreignKeys: string[];
  }>;
}
