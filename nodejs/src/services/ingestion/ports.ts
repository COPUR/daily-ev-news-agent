import type { ConnectorResult, JsonRecord } from "../../types/domain.js";
import type {
  IngestionRawItemInput,
  IngestionSource,
  IngestionSourceAttemptInput,
  ScrapeAdvisorInput,
  ScrapeAdvisorResult,
} from "./types.js";

export type IngestionConnectorPort = (
  sourceConfig: Record<string, unknown>,
  sourceName: string,
) => Promise<ConnectorResult>;

export type IngestionConnectorRegistry = Record<string, IngestionConnectorPort>;

export interface IngestionPersistencePort {
  listEnabledSources(): Promise<IngestionSource[]>;
  appendRawItem(item: IngestionRawItemInput): Promise<{ id: string; created: boolean }>;
  updateSourceConfig(sourceId: string, nextConfig: JsonRecord): Promise<void>;
  recordSourceAttempt(sourceId: string, attempt: IngestionSourceAttemptInput): Promise<void>;
}

export interface IngestionLoggerPort {
  logStep(args: {
    runId: string;
    level: "info" | "warning" | "error";
    step: "ingestion";
    message: string;
    sourceId?: string;
    payload?: JsonRecord;
    durationMs?: number;
  }): Promise<void>;
}

export interface IngestionScrapeAdvisorPort {
  advise(input: ScrapeAdvisorInput): Promise<ScrapeAdvisorResult>;
}
