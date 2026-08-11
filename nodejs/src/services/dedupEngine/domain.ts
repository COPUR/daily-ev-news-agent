import { createHash } from "node:crypto";
import { computeSimhash, cosineSimilarity, hammingDistance, localEmbedding, titleSimilarity } from "../../utils/text.js";
import type { DedupRawArticle } from "./types.js";

export type Candidate = {
  id: string;
  normalizedUrl: string;
  title: string;
  content: string;
  publishedAt: Date | null;
  simhash: bigint;
  embedding: number[];
};

export type Cluster = {
  primaryId: string;
  members: string[];
  reasons: string[];
};

export type DedupVerdict = "duplicate" | "not_duplicate" | "ambiguous";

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

export type DedupDecisionPolicy = {
  duplicateScoreThreshold: number;
  distinctScoreThreshold: number;
  weakSignalMargin: number;
  simhashWeakDistanceDelta: number;
  titleWeight: number;
  embeddingWeight: number;
  simhashWeight: number;
  aiConfidenceThreshold: number;
  aiMaxAdjudicationsPerRun: number;
};

export const DEFAULT_DEDUP_DECISION_POLICY: DedupDecisionPolicy = {
  duplicateScoreThreshold: 0.68,
  distinctScoreThreshold: 0.38,
  weakSignalMargin: 0.08,
  simhashWeakDistanceDelta: 4,
  titleWeight: 0.34,
  embeddingWeight: 0.41,
  simhashWeight: 0.25,
  aiConfidenceThreshold: 0.72,
  aiMaxAdjudicationsPerRun: 4,
};

export type DedupPairMetrics = {
  urlExact: boolean;
  titleSimilarity: number;
  simhashDistance: number;
  embeddingSimilarity: number;
};

export type DedupPairDecision = {
  verdict: DedupVerdict;
  rule: string;
  score: number;
  confidence: number;
  reasonCodes: string[];
  strongSignals: Array<"url" | "title" | "simhash" | "embedding">;
  weakSignals: Array<"title" | "simhash" | "embedding">;
  metrics: DedupPairMetrics;
};

export type DedupAiAdjudication = {
  verdict: DedupVerdict;
  confidence: number;
  reason: string;
  provider: string;
  model?: string | null;
};

export type DedupAiJudge = (args: {
  candidate: Candidate;
  primary: Candidate;
  deterministic: DedupPairDecision;
}) => Promise<DedupAiAdjudication>;

function normalizeContent(raw: string): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function roundTo(value: number, decimals = 4): number {
  const p = 10 ** decimals;
  return Math.round(value * p) / p;
}

function weightedScore(
  metrics: DedupPairMetrics,
  policy: DedupDecisionPolicy,
): number {
  const title = clamp01(metrics.titleSimilarity);
  const embedding = clamp01(metrics.embeddingSimilarity);
  const simhash = clamp01(1 - metrics.simhashDistance / 64);
  const sum = Math.max(0.0001, policy.titleWeight + policy.embeddingWeight + policy.simhashWeight);
  return roundTo((title * policy.titleWeight + embedding * policy.embeddingWeight + simhash * policy.simhashWeight) / sum);
}

function normalizeReasonToken(raw: string): string {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function buildCandidatesFromRawArticles(rawArticles: DedupRawArticle[]): Candidate[] {
  return (Array.isArray(rawArticles) ? rawArticles : []).map((article) => {
    const content = normalizeContent(article.content || article.title || "");
    return {
      id: String(article.id),
      normalizedUrl: String(article.normalizedUrl || "").trim(),
      title: String(article.title || "").trim(),
      content,
      publishedAt: article.publishedAt ? new Date(article.publishedAt) : null,
      simhash: computeSimhash(content),
      embedding: localEmbedding(content),
    } satisfies Candidate;
  });
}

export function evaluateDedupPair(
  candidate: Candidate,
  primary: Candidate,
  thresholds: DedupThresholds = DEFAULT_DEDUP_THRESHOLDS,
  policy: DedupDecisionPolicy = DEFAULT_DEDUP_DECISION_POLICY,
): DedupPairDecision {
  const metrics: DedupPairMetrics = {
    urlExact: Boolean(candidate.normalizedUrl && candidate.normalizedUrl === primary.normalizedUrl),
    titleSimilarity: roundTo(titleSimilarity(candidate.title, primary.title)),
    simhashDistance: hammingDistance(candidate.simhash, primary.simhash),
    embeddingSimilarity: roundTo(cosineSimilarity(candidate.embedding, primary.embedding)),
  };

  if (metrics.urlExact) {
    return {
      verdict: "duplicate",
      rule: "url_exact",
      score: 1,
      confidence: 1,
      reasonCodes: ["deterministic:url_exact", "url"],
      strongSignals: ["url"],
      weakSignals: [],
      metrics,
    };
  }

  const weakTitleThreshold = Math.max(0, thresholds.titleSimilarity - policy.weakSignalMargin);
  const weakEmbeddingThreshold = Math.max(0, thresholds.embeddingSimilarity - policy.weakSignalMargin);
  const weakSimhashThreshold = thresholds.simhashDistance + Math.max(1, Math.floor(policy.simhashWeakDistanceDelta));

  const strongSignals: Array<"url" | "title" | "simhash" | "embedding"> = [];
  const weakSignals: Array<"title" | "simhash" | "embedding"> = [];

  if (metrics.titleSimilarity >= thresholds.titleSimilarity) strongSignals.push("title");
  else if (metrics.titleSimilarity >= weakTitleThreshold) weakSignals.push("title");

  if (metrics.simhashDistance <= thresholds.simhashDistance) strongSignals.push("simhash");
  else if (metrics.simhashDistance <= weakSimhashThreshold) weakSignals.push("simhash");

  if (metrics.embeddingSimilarity >= thresholds.embeddingSimilarity) strongSignals.push("embedding");
  else if (metrics.embeddingSimilarity >= weakEmbeddingThreshold) weakSignals.push("embedding");

  const score = weightedScore(metrics, policy);
  const strongCount = strongSignals.length;
  const weakCount = weakSignals.length;

  if (strongCount >= 2 && score >= policy.duplicateScoreThreshold) {
    return {
      verdict: "duplicate",
      rule: "strong_signal_consensus",
      score,
      confidence: roundTo(Math.max(0.7, score)),
      reasonCodes: ["deterministic:strong_signal_consensus", ...strongSignals],
      strongSignals,
      weakSignals,
      metrics,
    };
  }

  if (strongCount >= 1 && weakCount >= 2 && score >= Math.min(0.95, policy.duplicateScoreThreshold + 0.06)) {
    return {
      verdict: "duplicate",
      rule: "high_precision_cross_signal",
      score,
      confidence: roundTo(Math.max(0.68, score)),
      reasonCodes: ["deterministic:high_precision_cross_signal", ...strongSignals, ...weakSignals.map((item) => `${item}_weak`)],
      strongSignals,
      weakSignals,
      metrics,
    };
  }

  if (strongCount === 0 && weakCount === 0 && score <= policy.distinctScoreThreshold) {
    return {
      verdict: "not_duplicate",
      rule: "low_overlap",
      score,
      confidence: roundTo(Math.max(0.72, 1 - score)),
      reasonCodes: ["deterministic:low_overlap"],
      strongSignals,
      weakSignals,
      metrics,
    };
  }

  return {
    verdict: "ambiguous",
    rule: "borderline_overlap",
    score,
    confidence: 0.5,
    reasonCodes: [
      "deterministic:borderline_overlap",
      ...strongSignals.map((item) => `${item}_strong`),
      ...weakSignals.map((item) => `${item}_weak`),
    ],
    strongSignals,
    weakSignals,
    metrics,
  };
}

function clusterDecisionOrder(a: { primaryId: string; decision: DedupPairDecision }, b: { primaryId: string; decision: DedupPairDecision }): number {
  if (b.decision.score !== a.decision.score) {
    return b.decision.score - a.decision.score;
  }
  return a.primaryId.localeCompare(b.primaryId);
}

export function clusterCandidates(
  candidates: Candidate[],
  thresholds: DedupThresholds = DEFAULT_DEDUP_THRESHOLDS,
  policy: DedupDecisionPolicy = DEFAULT_DEDUP_DECISION_POLICY,
): Cluster[] {
  const byId = new Map<string, Candidate>(candidates.map((candidate) => [candidate.id, candidate]));
  const clusters: Cluster[] = [];

  for (const candidate of candidates) {
    const duplicateMatches: Array<{ cluster: Cluster; primaryId: string; decision: DedupPairDecision }> = [];
    for (const cluster of clusters) {
      const primary = byId.get(cluster.primaryId);
      if (!primary) continue;
      const decision = evaluateDedupPair(candidate, primary, thresholds, policy);
      if (decision.verdict === "duplicate") {
        duplicateMatches.push({ cluster, primaryId: primary.id, decision });
      }
    }

    if (!duplicateMatches.length) {
      clusters.push({
        primaryId: candidate.id,
        members: [candidate.id],
        reasons: ["single"],
      });
      continue;
    }

    duplicateMatches.sort(clusterDecisionOrder);
    const picked = duplicateMatches[0];
    picked.cluster.members.push(candidate.id);
    picked.cluster.reasons.push(...picked.decision.reasonCodes);
  }

  return clusters;
}

export async function clusterCandidatesWithDecisionSupport(
  candidates: Candidate[],
  args?: {
    thresholds?: DedupThresholds;
    policy?: DedupDecisionPolicy;
    aiJudge?: DedupAiJudge | null;
  },
): Promise<Cluster[]> {
  const thresholds = args?.thresholds || DEFAULT_DEDUP_THRESHOLDS;
  const policy = args?.policy || DEFAULT_DEDUP_DECISION_POLICY;
  const aiJudge = args?.aiJudge || null;
  const byId = new Map<string, Candidate>(candidates.map((candidate) => [candidate.id, candidate]));
  const clusters: Cluster[] = [];
  let aiAdjudications = 0;
  const aiAdjudicationBudget = Math.max(0, Math.floor(policy.aiMaxAdjudicationsPerRun));

  for (const candidate of candidates) {
    const duplicateMatches: Array<{ cluster: Cluster; primaryId: string; decision: DedupPairDecision }> = [];
    const ambiguousMatches: Array<{ cluster: Cluster; primary: Candidate; decision: DedupPairDecision }> = [];

    for (const cluster of clusters) {
      const primary = byId.get(cluster.primaryId);
      if (!primary) continue;
      const decision = evaluateDedupPair(candidate, primary, thresholds, policy);
      if (decision.verdict === "duplicate") {
        duplicateMatches.push({ cluster, primaryId: primary.id, decision });
        continue;
      }
      if (decision.verdict === "ambiguous") {
        ambiguousMatches.push({ cluster, primary, decision });
      }
    }

    if (duplicateMatches.length) {
      duplicateMatches.sort(clusterDecisionOrder);
      const picked = duplicateMatches[0];
      picked.cluster.members.push(candidate.id);
      picked.cluster.reasons.push(...picked.decision.reasonCodes);
      continue;
    }

    if (aiJudge && ambiguousMatches.length && aiAdjudications < aiAdjudicationBudget) {
      ambiguousMatches.sort((left, right) =>
        clusterDecisionOrder(
          { primaryId: left.primary.id, decision: left.decision },
          { primaryId: right.primary.id, decision: right.decision },
        ));
      const best = ambiguousMatches[0];
      try {
        aiAdjudications += 1;
        const ai = await aiJudge({
          candidate,
          primary: best.primary,
          deterministic: best.decision,
        });
        const aiConfidence = clamp01(ai.confidence);
        if (ai.verdict === "duplicate" && aiConfidence >= policy.aiConfidenceThreshold) {
          best.cluster.members.push(candidate.id);
          best.cluster.reasons.push(
            ...best.decision.reasonCodes,
            "ai",
            `ai_provider:${normalizeReasonToken(ai.provider) || "unknown"}`,
            `ai_confidence:${aiConfidence.toFixed(2)}`,
          );
          continue;
        }
      } catch {
        // AI adjudication failures should never break deterministic dedup behavior.
      }
    }

    clusters.push({
      primaryId: candidate.id,
      members: [candidate.id],
      reasons: ["single"],
    });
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
