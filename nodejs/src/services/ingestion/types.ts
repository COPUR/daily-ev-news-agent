import type { JsonRecord } from "../../types/domain.js";

export type IngestionSourceType = "rss" | "scrape" | "x" | "grok" | string;

export interface IngestionSource {
  id: number;
  name: string;
  sourceType: IngestionSourceType;
  pollingMinutes: number;
  lastFetchedAt: Date | null;
  config: JsonRecord;
}

export interface IngestionSignalSnapshot {
  signalScore: number;
  jargonScore: number;
  trendPack: string | null;
  is2026Trend: boolean;
  accepted: boolean;
  skipReason: string | null;
  minSignalScore: number;
  signalsJson: Record<string, unknown>;
}

export interface IngestionRawItemInput {
  sourceId: number;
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
  sourceIdsForDue: number[];
}
