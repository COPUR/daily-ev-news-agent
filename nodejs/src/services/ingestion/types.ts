import type { JsonRecord } from "../../types/domain.js";

export type IngestionSourceType = "rss" | "scrape" | "x" | "grok" | string;

export interface IngestionSource {
  id: string;
  name: string;
  sourceType: IngestionSourceType;
  pollingMinutes: number;
  lastFetchedAt: Date | null;
  lastAttemptAt?: Date | null;
  nextAttemptAt?: Date | null;
  consecutiveFailures?: number;
  lastAttemptOutcome?: "success" | "failed" | "skipped" | "blocked" | null;
  lastAttemptError?: string | null;
  config: JsonRecord;
}

export interface IngestionSourceAttemptInput {
  attemptedAt: Date;
  nextAttemptAt: Date | null;
  consecutiveFailures: number;
  outcome: "success" | "failed" | "skipped" | "blocked";
  error: string | null;
  disabled?: boolean;
  disabledReason?: string | null;
}

export type ScrapeIssueCode =
  | "ACCESS_BLOCKED"
  | "BOT_CHALLENGE"
  | "LIST_FETCH_FAILED"
  | "ROBOTS_DENIED"
  | "SELECTOR_FALLBACK"
  | "RSS_FALLBACK"
  | "DATE_MISSING"
  | "EMPTY_RESULT"
  | "UNKNOWN_FAILURE";

export type ScrapeAdvisorAction =
  | "keep_config"
  | "review_access"
  | "review_selectors"
  | "review_official_feed"
  | "review_date_extraction"
  | "disable_source"
  | "manual_review";

export type SourceContinuityPolicy = {
  preserveSource: true;
  accessCircumventionAllowed: false;
  approvedAlternativesOnly: true;
  allowedChannels: readonly ["official_rss", "official_api", "official_newsletter", "approved_syndication"];
};

export interface ScrapeAdvisorInput {
  sourceId: string;
  sourceName: string;
  sourceType: string;
  sourceConfig: JsonRecord;
  recordsCount: number;
  warnings: string[];
  errors: string[];
  consecutiveFailures: number;
}

export interface ScrapeAdvisorResult {
  status: "completed";
  advisory: true;
  action: ScrapeAdvisorAction;
  diagnosis: string;
  confidence: number;
  issueCodes: ScrapeIssueCode[];
  continuityPolicy: SourceContinuityPolicy;
  provider: string;
  model: string;
  durationMs: number;
}

export interface IngestionSignalSnapshot {
  signalScore: number;
  jargonScore: number;
  trendPack: string | null;
  is2026Trend: boolean;
  accepted: boolean;
  skipReason: string | null;
  minSignalScore: number;
  signals: Record<string, unknown>;
}

export interface IngestionRawItemInput {
  sourceId: string;
  runId: string;
  externalId: string | null;
  title: string;
  url: string;
  normalizedUrl: string;
  publishedAt: Date;
  author: string | null;
  summary: string | null;
  rawPayload: JsonRecord;
}

export interface IngestionRunResult {
  itemsIngested: number;
  errorsCount: number;
  sources: JsonRecord[];
  sourceIdsForDue: string[];
}
