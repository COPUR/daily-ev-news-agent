import { ArticleStatus, Topic } from "@prisma/client";

export type ContentInvariantSeverity = "error" | "warning";

export interface ContentInvariantViolation {
  code: string;
  severity: ContentInvariantSeverity;
  message: string;
  context?: Record<string, unknown>;
}

export interface ContentRawItemRecord {
  id: number;
  sourceId: number;
  title: string;
  url: string;
  normalizedUrl: string;
  publishedAt: Date | null;
  author: string | null;
  summary: string | null;
  rawPayload: string | null;
}

export interface ContentSourceRecord {
  id: number;
  tagsJson: string | null;
}

export interface ContentSignalSnapshot {
  signalScore: number;
  jargonScore: number;
  trendPack: string | null;
  is2026Trend: boolean;
  accepted: boolean;
  skipReason: string | null;
  minSignalScore: number;
  signalsJson: Record<string, unknown> | null;
}

export interface ContentArticleCreateInput {
  sourceId: number;
  rawItemId: number;
  title: string;
  url: string;
  normalizedUrl: string;
  canonicalDomain: string | null;
  publishedAt: Date | null;
  author: string | null;
  summary: string | null;
  language: string;
  tagsJson: string | null;
  topic: Topic;
  status: ArticleStatus;
  signalsJson: string | null;
  jargonScore: number | null;
  trendPack: string | null;
  is2026Trend: boolean;
  extractedFactsJson: string | null;
}

export interface ContentNormalizationResult {
  created: number;
  accepted: number;
  rejected: number;
  skipped: number;
  invariantViolations: ContentInvariantViolation[];
}

export interface ContentEnrichmentCandidate {
  id: number;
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
