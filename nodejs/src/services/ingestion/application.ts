import { coercePublishedAt, ingestionWindowUtc, isWithinIngestionWindow } from "../newsDatePolicy.js";
import { evaluate2026Signal, parseSourceSignalConfig } from "../taxonomy.js";
import type { ConnectorResult, JsonRecord } from "../../types/domain.js";
import type { IngestionConnectorRegistry, IngestionLoggerPort, IngestionPersistencePort } from "./ports.js";
import type { IngestionRawItemInput, IngestionRunResult, IngestionSignalSnapshot, IngestionSource } from "./types.js";

export interface RunIngestionApplicationArgs {
  runId: string;
  lookbackDays: number;
  respectPolling: boolean;
  requestRateLimitMs: number;
  connectors: IngestionConnectorRegistry;
  persistence: IngestionPersistencePort;
  logger: IngestionLoggerPort;
  normalizeUrl: (url: string) => string;
  now?: Date;
  delay?: (ms: number) => Promise<void>;
}

function sourceIsDue(
  lastFetchedAt: Date | null,
  pollingMinutes: number,
  referenceNow: Date,
): { due: boolean; nextDue?: Date } {
  if (pollingMinutes <= 0 || !lastFetchedAt) {
    return { due: true };
  }
  const nextDue = new Date(lastFetchedAt.getTime() + pollingMinutes * 60_000);
  return { due: referenceNow.getTime() >= nextDue.getTime(), nextDue };
}

function detectUnconfiguredConnector(warnings: string[]): string | null {
  for (const warning of warnings) {
    const text = String(warning || "");
    const normalized = text.toLowerCase();
    if (normalized.includes("connector disabled")) return text;
    if (normalized.includes("not configured") && normalized.includes("disabled")) return text;
  }
  return null;
}

function asRecord(value: unknown): JsonRecord {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as JsonRecord;
  }
  return {};
}

function toSignalSnapshot(value: ReturnType<typeof evaluate2026Signal>): IngestionSignalSnapshot {
  return {
    signalScore: value.signalScore,
    jargonScore: value.jargonScore,
    trendPack: value.trendPack,
    is2026Trend: value.is2026Trend,
    accepted: value.accepted,
    skipReason: value.skipReason,
    minSignalScore: value.minSignalScore,
    signalsJson: value.signalsJson,
  };
}

function unknownConnectorResult(sourceType: string): ConnectorResult {
  return { records: [], warnings: [], errors: [`Unknown source type: ${sourceType}`] };
}

async function defaultDelay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadConnectorResult(args: {
  source: IngestionSource;
  connectors: IngestionConnectorRegistry;
}): Promise<ConnectorResult> {
  const connector = args.connectors[String(args.source.sourceType || "").trim()];
  if (!connector) {
    return unknownConnectorResult(String(args.source.sourceType || ""));
  }
  return connector(args.source.config, args.source.name);
}

export async function runIngestionApplication(args: RunIngestionApplicationArgs): Promise<IngestionRunResult> {
  const now = args.now || new Date();
  const window = ingestionWindowUtc(now, args.lookbackDays);
  const delay = args.delay || defaultDelay;
  const sources = await args.persistence.listEnabledSources();

  let itemsIngested = 0;
  let errorsCount = 0;
  const sourceSummary: JsonRecord[] = [];
  const sourceIdsForDue = new Set<number>();

  for (const source of sources) {
    const started = Date.now();
    const config = asRecord(source.config);
    const signalConfig = parseSourceSignalConfig(config);

    const dueInfo = sourceIsDue(source.lastFetchedAt, source.pollingMinutes, now);
    if (args.respectPolling && !dueInfo.due) {
      const lastFetched = source.lastFetchedAt?.toISOString() ?? "never";
      const nextDue = dueInfo.nextDue?.toISOString() ?? "unknown";
      await args.logger.logStep({
        runId: args.runId,
        level: "info",
        step: "ingestion",
        sourceId: source.id,
        message: `Source skipped (not due): ${source.name} (polling=${source.pollingMinutes}m, lastFetchedAt=${lastFetched}, nextDueAt=${nextDue})`,
        payload: {
          skipReason: "not_due",
          pollingMinutes: source.pollingMinutes,
          lastFetchedAt: source.lastFetchedAt?.toISOString() ?? null,
          nextDueAt: dueInfo.nextDue?.toISOString() ?? null,
        },
        durationMs: Date.now() - started,
      });
      sourceSummary.push({
        sourceId: source.id,
        sourceName: source.name,
        ingested: 0,
        errors: [],
        warnings: [],
        skipped: true,
        skipReason: "not_due",
        skipDetails: {
          pollingMinutes: source.pollingMinutes,
          lastFetchedAt: source.lastFetchedAt?.toISOString() ?? null,
          nextDueAt: dueInfo.nextDue?.toISOString() ?? null,
        },
      });
      continue;
    }

    if (!args.respectPolling && !dueInfo.due) {
      const lastFetched = source.lastFetchedAt?.toISOString() ?? "never";
      const nextDue = dueInfo.nextDue?.toISOString() ?? "unknown";
      await args.logger.logStep({
        runId: args.runId,
        level: "info",
        step: "ingestion",
        sourceId: source.id,
        message: `Source due override (manual/api run): ${source.name} (polling=${source.pollingMinutes}m, lastFetchedAt=${lastFetched}, nextDueAt=${nextDue})`,
        payload: {
          dueOverride: true,
          pollingMinutes: source.pollingMinutes,
          lastFetchedAt: source.lastFetchedAt?.toISOString() ?? null,
          nextDueAt: dueInfo.nextDue?.toISOString() ?? null,
        },
        durationMs: Date.now() - started,
      });
    }

    const result = await loadConnectorResult({
      source,
      connectors: args.connectors,
    });
    const unconfigured = detectUnconfiguredConnector(result.warnings);
    if (unconfigured && result.records.length === 0 && result.errors.length === 0) {
      await args.logger.logStep({
        runId: args.runId,
        level: "warning",
        step: "ingestion",
        sourceId: source.id,
        message: `Source skipped (unconfigured): ${source.name} (${unconfigured})`,
        payload: {
          skipReason: "unconfigured",
          warning: unconfigured,
        },
        durationMs: Date.now() - started,
      });
      sourceSummary.push({
        sourceId: source.id,
        sourceName: source.name,
        fetched: 0,
        ingested: 0,
        skippedOutOfRange: 0,
        ingestionWindow: window,
        warnings: result.warnings,
        errors: result.errors,
        skipped: true,
        skipReason: "unconfigured",
        skipDetails: { warning: unconfigured },
      });
      continue;
    }

    let storedRecords = 0;
    let skippedOutOfRange = 0;
    let skippedMissingPublishedAt = 0;
    let signalAcceptedCount = 0;
    let signalRejectedCount = 0;
    const signalRejectedExamples: Array<{ title: string; reason: string }> = [];

    for (const record of result.records) {
      const publishedAt = coercePublishedAt(record.publishedAt);
      if (!publishedAt) {
        skippedMissingPublishedAt += 1;
        continue;
      }
      if (!isWithinIngestionWindow(publishedAt, window)) {
        skippedOutOfRange += 1;
        continue;
      }

      const signal = toSignalSnapshot(
        evaluate2026Signal(
          {
            title: record.title,
            summary: record.summary,
            url: record.url,
            payload: record.payload,
          },
          signalConfig,
        ),
      );
      if (signal.accepted) {
        signalAcceptedCount += 1;
      } else {
        signalRejectedCount += 1;
        if (signal.skipReason && signalRejectedExamples.length < 5) {
          signalRejectedExamples.push({
            title: record.title,
            reason: signal.skipReason,
          });
        }
      }

      const rawItem: IngestionRawItemInput = {
        sourceId: source.id,
        runId: args.runId,
        externalId: record.externalId ?? null,
        title: record.title,
        url: record.url,
        normalizedUrl: args.normalizeUrl(record.url),
        publishedAt,
        author: record.author ?? null,
        summary: record.summary ?? null,
        rawPayload: {
          ...asRecord(record.payload),
          signal,
        },
      };
      await args.persistence.appendRawItem(rawItem);
      storedRecords += 1;
      itemsIngested += 1;
    }

    errorsCount += result.errors.length;
    sourceSummary.push({
      sourceId: source.id,
      sourceName: source.name,
      fetched: result.records.length,
      ingested: storedRecords,
      skippedMissingPublishedAt,
      skippedOutOfRange,
      signalAcceptedCount,
      signalRejectedCount,
      signalRejectedExamples,
      ingestionWindow: window,
      warnings: result.warnings,
      errors: result.errors,
      skipped: false,
    });

    const sourceConfigUpdates = asRecord(result.sourceConfigUpdates);
    await args.persistence.updateSourceConfig(source.id, {
      ...config,
      ...sourceConfigUpdates,
    });

    if (result.errors.length === 0) {
      sourceIdsForDue.add(source.id);
    }

    for (const warning of result.warnings) {
      const text = String(warning || "");
      const normalized = text.toLowerCase();
      const level: "info" | "warning" = normalized.startsWith("early_stop:") ? "info" : "warning";
      await args.logger.logStep({
        runId: args.runId,
        level,
        step: "ingestion",
        sourceId: source.id,
        message: `[${source.name}] ${text}`,
      });
    }

    for (const error of result.errors) {
      await args.logger.logStep({
        runId: args.runId,
        level: "error",
        step: "ingestion",
        sourceId: source.id,
        message: `[${source.name}] ${error}`,
      });
    }

    await args.logger.logStep({
      runId: args.runId,
      level: "info",
      step: "ingestion",
      sourceId: source.id,
      message: `Source ingested: ${source.name}`,
      payload: {
        fetched: result.records.length,
        ingested: storedRecords,
        skippedMissingPublishedAt,
        skippedOutOfRange,
        signalAcceptedCount,
        signalRejectedCount,
        signalRejectedExamples,
        ingestionWindow: window,
      },
      durationMs: Date.now() - started,
    });

    if (args.requestRateLimitMs > 0) {
      await delay(args.requestRateLimitMs);
    }
  }

  return {
    itemsIngested,
    errorsCount,
    sources: sourceSummary,
    sourceIdsForDue: [...sourceIdsForDue],
  };
}
