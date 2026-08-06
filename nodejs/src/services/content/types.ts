import type { ArticleStatus, Topic } from "../../domain/persistence.js";

export type ContentInvariantSeverity = "error" | "warning";

export interface ContentInvariantViolation {
  code: string;
  severity: ContentInvariantSeverity;
  message: string;
  context?: Record<string, unknown>;
}

export interface ContentRawItemRecord {
  id: string;
  sourceId: string;
  title: string;
  url: string;
  normalizedUrl: string;
  publishedAt: Date | null;
  author: string | null;
  summary: string | null;
  rawPayload: Record<string, unknown> | null;
}

export interface ContentSourceRecord {
  id: string;
  tags: string[];
}

export interface ContentSignalSnapshot {
  signalScore: number;
  jargonScore: number;
  trendPack: string | null;
  is2026Trend: boolean;
  accepted: boolean;
  skipReason: string | null;
  minSignalScore: number;
  signals: Record<string, unknown> | null;
}

export interface ContentArticleCreateInput {
  sourceId: string;
  rawItemId: string;
  ingestionRunId: string;
  title: string;
  url: string;
  normalizedUrl: string;
  canonicalDomain: string | null;
  publishedAt: Date | null;
  author: string | null;
  summary: string | null;
  language: string;
  tags: string[];
  topic: Topic;
  status: ArticleStatus;
  signals: Record<string, unknown> | null;
  jargonScore: number | null;
  trendPack: string | null;
  is2026Trend: boolean;
  extractedFacts: Record<string, unknown> | null;
}

export interface ContentNormalizationResult {
  created: number;
  accepted: number;
  rejected: number;
  skipped: number;
  invariantViolations: ContentInvariantViolation[];
}

export interface ContentEnrichmentCandidate {
  id: string;
}

export interface ContentEnrichmentResult {
  attempted: number;
  enriched: number;
  missingAfter: number;
}

export interface ContentDedupRequestResult {
  duplicatesCount: number;
  requestedEventId: string | null;
  dedupRunId: string;
  dedupStatus: "success" | "failed";
}
