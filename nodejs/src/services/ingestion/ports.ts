import type { ConnectorResult, JsonRecord } from "../../types/domain.js";
import type { IngestionRawItemInput, IngestionSource } from "./types.js";

export type IngestionConnectorPort = (
  sourceConfig: Record<string, unknown>,
  sourceName: string,
) => Promise<ConnectorResult>;

export type IngestionConnectorRegistry = Record<string, IngestionConnectorPort>;

export interface IngestionPersistencePort {
  listEnabledSources(): Promise<IngestionSource[]>;
  appendRawItem(item: IngestionRawItemInput): Promise<void>;
  updateSourceConfig(sourceId: string, nextConfig: JsonRecord): Promise<void>;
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
