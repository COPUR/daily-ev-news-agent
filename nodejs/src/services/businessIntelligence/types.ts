export const BUSINESS_NEWS_TOPICS = [
  "AV",
  "VEHICLE_SOFTWARE",
  "BMS",
  "BATTERY",
  "SDV",
  "EV",
  "OTHER",
] as const;

export const BUSINESS_NEWS_STATUSES = ["new", "duplicate", "ignored", "selected"] as const;

export type BusinessNewsTopic = (typeof BUSINESS_NEWS_TOPICS)[number];
export type BusinessNewsStatus = (typeof BUSINESS_NEWS_STATUSES)[number];

export interface BusinessNewsQuery {
  query?: string;
  publishedFrom?: string;
  publishedTo?: string;
  days?: number;
  topic?: BusinessNewsTopic;
  trendPack?: string;
  is2026Trend?: boolean;
  status?: BusinessNewsStatus;
  minJargonScore?: number;
  includeDuplicates?: boolean;
  limit?: number;
  offset?: number;
}

export interface BusinessNewsReadFilter {
  query: string | null;
  publishedFrom: Date;
  publishedToExclusive: Date;
  topic: BusinessNewsTopic | null;
  trendPack: string | null;
  is2026Trend: boolean | null;
  status: BusinessNewsStatus | null;
  minJargonScore: number | null;
  includeDuplicates: boolean;
  limit: number;
  offset: number;
}

export interface BusinessNewsItem {
  id: string;
  title: string;
  url: string;
  summary: string;
  source: { id: string; name: string };
  publishedAt: string | null;
  language: string;
  topic: BusinessNewsTopic;
  status: BusinessNewsStatus;
  relevanceScore: number | null;
  jargonScore: number | null;
  trendPack: string | null;
  is2026Trend: boolean;
  tags: string[];
}

export interface BusinessNewsPage {
  items: BusinessNewsItem[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  window: { from: string; toExclusive: string };
}

export interface DailyBusinessBrief {
  id: string;
  postDate: string;
  language: "en" | "tr";
  headline: string;
  contentText: string;
  status: string;
  generatedBy: string;
  createdAt: string | null;
  pipelineRunId: string | null;
  articles: BusinessNewsItem[];
}

export interface IngestionSourceReport {
  sourceId: string;
  sourceName: string;
  fetched: number;
  ingested: number;
  signalAcceptedCount: number;
  signalRejectedCount: number;
  warningsCount: number;
  errorsCount: number;
  skipped: boolean;
  skipReason: string | null;
  outcome: string | null;
}

export interface PipelineBusinessReport {
  runId: string;
  trigger: string;
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  correlationId: string | null;
  traceId: string | null;
  counts: {
    itemsIngested: number;
    itemsNormalized: number;
    duplicates: number;
    selected: number;
    errors: number;
    signalAccepted: number;
    signalRejected: number;
  };
  sources: IngestionSourceReport[];
}

export interface BusinessIntelligenceEnvelope<T> {
  generatedAt: string;
  dataClassification: "untrusted_external_content";
  instructionBoundary: string;
  data: T;
}
