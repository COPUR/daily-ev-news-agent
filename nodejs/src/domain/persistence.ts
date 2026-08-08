export const SourceType = {
  rss: "rss",
  scrape: "scrape",
  x: "x",
  grok: "grok",
} as const;
export type SourceType = (typeof SourceType)[keyof typeof SourceType];

export const Topic = {
  AV: "AV",
  VEHICLE_SOFTWARE: "VEHICLE_SOFTWARE",
  BMS: "BMS",
  BATTERY: "BATTERY",
  SDV: "SDV",
  EV: "EV",
  OTHER: "OTHER",
} as const;
export type Topic = (typeof Topic)[keyof typeof Topic];

export const ArticleStatus = {
  new: "new",
  duplicate: "duplicate",
  ignored: "ignored",
  selected: "selected",
} as const;
export type ArticleStatus = (typeof ArticleStatus)[keyof typeof ArticleStatus];

export const RunStatus = {
  running: "running",
  success: "success",
  partial: "partial",
  failed: "failed",
} as const;
export type RunStatus = (typeof RunStatus)[keyof typeof RunStatus];

export const RunTrigger = {
  scheduled: "scheduled",
  manual: "manual",
  api: "api",
} as const;
export type RunTrigger = (typeof RunTrigger)[keyof typeof RunTrigger];

export const AiHarnessRunStatus = {
  running: "running",
  completed: "completed",
  blocked: "blocked",
  failed: "failed",
} as const;
export type AiHarnessRunStatus = (typeof AiHarnessRunStatus)[keyof typeof AiHarnessRunStatus];

export const AiHarnessStepStatus = {
  completed: "completed",
  blocked: "blocked",
  failed: "failed",
} as const;
export type AiHarnessStepStatus = (typeof AiHarnessStepStatus)[keyof typeof AiHarnessStepStatus];

export const NewsletterDocStatus = {
  draft: "draft",
  authorized: "authorized",
  posted: "posted",
  manual_posted: "manual_posted",
  deleted: "deleted",
} as const;
export type NewsletterDocStatus = (typeof NewsletterDocStatus)[keyof typeof NewsletterDocStatus];

export type SortOrder = "asc" | "desc";

export interface ArticleRecord {
  id: string;
  sourceId: string;
  rawItemId?: string | null;
  ingestionRunId?: string | null;
  title: string;
  url: string;
  normalizedUrl: string;
  canonicalDomain?: string | null;
  publishedAt?: Date | null;
  author?: string | null;
  summary?: string | null;
  fullText?: string | null;
  language: string;
  tags: string[];
  entities?: Record<string, unknown> | null;
  topic: Topic;
  sentiment?: number | null;
  simhashValue?: string | null;
  contentFingerprint?: string | null;
  embedding?: number[] | null;
  status: ArticleStatus;
  clusterId?: string | null;
  relevanceScore?: number | null;
  signals?: Record<string, unknown> | null;
  jargonScore?: number | null;
  trendPack?: string | null;
  is2026Trend: boolean;
  extractedFacts?: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
}
