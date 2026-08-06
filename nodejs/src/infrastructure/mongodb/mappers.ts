import type { ArticleRecord } from "../../domain/persistence.js";
import { ArticleStatus, Topic } from "../../domain/persistence.js";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function toArticleRecord(value: unknown): ArticleRecord {
  const row = record(value);
  if (!row) throw new Error("MongoDB article mapper received a non-document value.");
  return {
    id: String(row._id),
    sourceId: String(row.sourceId),
    rawItemId: row.rawItemId == null ? null : String(row.rawItemId),
    ingestionRunId: row.ingestionRunId == null ? null : String(row.ingestionRunId),
    title: String(row.title ?? ""),
    url: String(row.url ?? ""),
    normalizedUrl: String(row.normalizedUrl ?? ""),
    canonicalDomain: row.canonicalDomain == null ? null : String(row.canonicalDomain),
    publishedAt: row.publishedAt instanceof Date ? row.publishedAt : null,
    author: row.author == null ? null : String(row.author),
    summary: row.summary == null ? null : String(row.summary),
    fullText: row.fullText == null ? null : String(row.fullText),
    language: String(row.language ?? "en"),
    tags: Array.isArray(row.tags) ? row.tags.map(String) : [],
    entities: record(row.entities),
    topic: Object.values(Topic).includes(row.topic as Topic) ? (row.topic as Topic) : Topic.OTHER,
    sentiment: row.sentiment == null ? null : Number(row.sentiment),
    simhashValue: row.simhashValue == null ? null : String(row.simhashValue),
    contentFingerprint: row.contentFingerprint == null ? null : String(row.contentFingerprint),
    embedding: Array.isArray(row.embedding) ? row.embedding.map(Number) : null,
    status: Object.values(ArticleStatus).includes(row.status as ArticleStatus)
      ? (row.status as ArticleStatus)
      : ArticleStatus.new,
    clusterId: row.clusterId == null ? null : String(row.clusterId),
    relevanceScore: row.relevanceScore == null ? null : Number(row.relevanceScore),
    signals: record(row.signals),
    jargonScore: row.jargonScore == null ? null : Number(row.jargonScore),
    trendPack: row.trendPack == null ? null : String(row.trendPack),
    is2026Trend: Boolean(row.is2026Trend),
    extractedFacts: record(row.extractedFacts),
    createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(0),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt : new Date(0),
  };
}
