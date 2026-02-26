import { createHash } from "node:crypto";
import { computeSimhash, cosineSimilarity, hammingDistance, localEmbedding, titleSimilarity } from "../../utils/text.js";
import type { DedupRawArticle } from "./types.js";

export type Candidate = {
  id: number;
  normalizedUrl: string;
  title: string;
  content: string;
  publishedAt: Date | null;
  simhash: bigint;
  embedding: number[];
};

export type Cluster = {
  primaryId: number;
  members: number[];
  reasons: string[];
};

export type DedupThresholds = {
  titleSimilarity: number;
  simhashDistance: number;
  embeddingSimilarity: number;
};

export const DEFAULT_DEDUP_THRESHOLDS: DedupThresholds = {
  titleSimilarity: 0.88,
  simhashDistance: 8,
  embeddingSimilarity: 0.82,
};

function normalizeContent(raw: string): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildCandidatesFromRawArticles(rawArticles: DedupRawArticle[]): Candidate[] {
  return (Array.isArray(rawArticles) ? rawArticles : []).map((article) => {
    const content = normalizeContent(article.content || article.title || "");
    return {
      id: Number(article.id),
      normalizedUrl: String(article.normalizedUrl || "").trim(),
      title: String(article.title || "").trim(),
      content,
      publishedAt: article.publishedAt ? new Date(article.publishedAt) : null,
      simhash: computeSimhash(content),
      embedding: localEmbedding(content),
    } satisfies Candidate;
  });
}

export function clusterCandidates(
  candidates: Candidate[],
  thresholds: DedupThresholds = DEFAULT_DEDUP_THRESHOLDS,
): Cluster[] {
  const byId = new Map<number, Candidate>(candidates.map((candidate) => [candidate.id, candidate]));
  const clusters: Cluster[] = [];

  for (const candidate of candidates) {
    let matched: Cluster | undefined;
    for (const cluster of clusters) {
      const primary = byId.get(cluster.primaryId);
      if (!primary) continue;

      const reasons: string[] = [];

      if (candidate.normalizedUrl === primary.normalizedUrl) {
        reasons.push("url");
      }
      if (titleSimilarity(candidate.title, primary.title) >= thresholds.titleSimilarity) {
        reasons.push("title");
      }
      if (hammingDistance(candidate.simhash, primary.simhash) <= thresholds.simhashDistance) {
        reasons.push("simhash");
      }
      if (cosineSimilarity(candidate.embedding, primary.embedding) >= thresholds.embeddingSimilarity) {
        reasons.push("embedding");
      }

      if (reasons.length > 0) {
        matched = cluster;
        matched.members.push(candidate.id);
        matched.reasons.push(...reasons);
        break;
      }
    }

    if (!matched) {
      clusters.push({
        primaryId: candidate.id,
        members: [candidate.id],
        reasons: ["single"],
      });
    }
  }

  return clusters;
}

export function simhashHex(value: bigint): string {
  return value.toString(16).padStart(16, "0");
}

export function contentHash(content: string): string {
  return createHash("sha256")
    .update(normalizeContent(content))
    .digest("hex");
}
