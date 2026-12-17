import { env } from "../../config/env.js";
import { validatePublicHttpUrlSyntax } from "../../infrastructure/http/publicHttpClient.js";
import { coercePublishedAt, ingestionWindowUtc, isWithinIngestionWindow } from "../newsDatePolicy.js";
import { evaluate2026Signal, parseSourceSignalConfig } from "../taxonomy.js";
import type { ConnectorResult, JsonRecord } from "../../types/domain.js";
import type {
  IngestionConnectorPort,
  IngestionConnectorRegistry,
  IngestionLoggerPort,
  IngestionPersistencePort,
  IngestionScrapeAdvisorPort,
} from "./ports.js";
import type { IngestionRawItemInput, IngestionRunResult, IngestionSignalSnapshot, IngestionSource } from "./types.js";
import { evaluateSourceAccess, type SourceAccessPolicy } from "./sourceAccessPolicy.js";

export const INGESTION_FALLBACK_IO_BUDGETS = {
  maxFallbackConnectorCalls: 2,
  repeatedBlockThresholdForApiFirst: 2,
  repeatedBlockDisableThreshold: 3,
} as const;

export interface RunIngestionApplicationArgs {
  runId: string;
  lookbackDays: number;
  respectPolling: boolean;
  requestRateLimitMs: number;
  sourceConcurrency?: number;
  feedFallbackEnabled?: boolean;
  scrapeAdvisor?: IngestionScrapeAdvisorPort | null;
  scrapeAdvisorMinFailures?: number;
  scrapeAdvisorMaxPerRun?: number;
  connectors: IngestionConnectorRegistry;
  persistence: IngestionPersistencePort;
  logger: IngestionLoggerPort;
  normalizeUrl: (url: string) => string;
  now?: Date;
  delay?: (ms: number) => Promise<void>;
  sourceAccessPolicy?: SourceAccessPolicy | null;
}

function sourceIsDue(
  lastFetchedAt: Date | null,
  pollingMinutes: number,
  referenceNow: Date,
  nextAttemptAt?: Date | null,
): { due: boolean; nextDue?: Date } {
  if (nextAttemptAt && referenceNow.getTime() < nextAttemptAt.getTime()) {
    return { due: false, nextDue: nextAttemptAt };
  }
  if (pollingMinutes <= 0 || !lastFetchedAt) {
    return { due: true };
  }
  const nextDue = new Date(lastFetchedAt.getTime() + pollingMinutes * 60_000);
  return { due: referenceNow.getTime() >= nextDue.getTime(), nextDue };
}

export function sourceFailureBackoffMinutes(consecutiveFailures: number, pollingMinutes: number): number {
  const failureNumber = Math.max(1, Math.floor(consecutiveFailures));
  const pollingCap = pollingMinutes > 0 ? pollingMinutes : 360;
  return Math.min(pollingCap, 15 * (2 ** Math.min(failureNumber - 1, 10)));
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
    signals: value.signals,
  };
}

function unknownConnectorResult(sourceType: string): ConnectorResult {
  return { records: [], warnings: [], errors: [`Unknown source type: ${sourceType}`] };
}

async function defaultDelay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function parseApprovedFallbackUrl(rawUrl: unknown): { url: string | null; rejectedUnsafe: boolean } {
  const candidate = String(rawUrl ?? "").trim();
  if (!candidate) return { url: null, rejectedUnsafe: false };
  try {
    return { url: validatePublicHttpUrlSyntax(candidate).toString(), rejectedUnsafe: false };
  } catch {
    return { url: null, rejectedUnsafe: true };
  }
}

function readConfigFallbackValues(rawValue: unknown): string[] {
  if (Array.isArray(rawValue)) {
    return rawValue.map((item) => String(item ?? "").trim()).filter(Boolean);
  }
  const single = String(rawValue ?? "").trim();
  return single ? [single] : [];
}

function hasAnyConfiguredFallbackValue(config: JsonRecord): boolean {
  const keys = [
    "apiFallbackUrl",
    "officialApiUrl",
    "apiFallbackUrls",
    "officialApiUrls",
    "feedFallbackUrl",
    "rssFallbackUrl",
    "rssFallbackUrls",
    "feedUrl",
  ];
  return keys.some((key) => readConfigFallbackValues(config[key]).length > 0);
}

type FallbackCandidate = {
  channel: "official_api" | "official_rss";
  url: string;
  connector: IngestionConnectorPort;
};

function collectApprovedFallbacks(
  config: JsonRecord,
  connectors: IngestionConnectorRegistry,
): { candidates: FallbackCandidate[]; rejectedUnsafe: boolean } {
  const candidates: FallbackCandidate[] = [];
  const seenUrls = new Set<string>();
  let rejectedUnsafe = false;
  const specs: Array<{ keys: string[]; connectorKey: string; channel: "official_api" | "official_rss" }> = [
    {
      keys: ["apiFallbackUrl", "officialApiUrl", "apiFallbackUrls", "officialApiUrls"],
      connectorKey: "official_api",
      channel: "official_api",
    },
    {
      keys: ["feedFallbackUrl", "rssFallbackUrl", "rssFallbackUrls", "feedUrl"],
      connectorKey: "rss",
      channel: "official_rss",
    },
  ];
  for (const spec of specs) {
    if (candidates.length >= INGESTION_FALLBACK_IO_BUDGETS.maxFallbackConnectorCalls) break;
    const connector = connectors[spec.connectorKey];
    for (const key of spec.keys) {
      for (const rawValue of readConfigFallbackValues(config[key])) {
        if (candidates.length >= INGESTION_FALLBACK_IO_BUDGETS.maxFallbackConnectorCalls) break;
        const checked = parseApprovedFallbackUrl(rawValue);
        if (checked.rejectedUnsafe) rejectedUnsafe = true;
        if (checked.url && typeof connector === "function" && !seenUrls.has(checked.url)) {
          seenUrls.add(checked.url);
          candidates.push({ channel: spec.channel, url: checked.url, connector });
        }
      }
      if (candidates.length >= INGESTION_FALLBACK_IO_BUDGETS.maxFallbackConnectorCalls) break;
    }
  }
  return { candidates, rejectedUnsafe };
}

async function tryApprovedFallbacks(args: {
  source: IngestionSource;
  baseConfig: JsonRecord;
  candidates: FallbackCandidate[];
}): Promise<{
  result: ConnectorResult | null;
  fallbackUsed: boolean;
  fallbackChannel: "official_api" | "official_rss" | null;
  fallbackSucceeded: boolean;
  allEmptyWithoutErrors: boolean;
  warnings: string[];
  errors: string[];
}> {
  const collectedWarnings: string[] = [];
  const collectedErrors: string[] = [];
  let sawCandidate = false;
  let sawError = false;
  for (const candidate of args.candidates.slice(0, INGESTION_FALLBACK_IO_BUDGETS.maxFallbackConnectorCalls)) {
    sawCandidate = true;
    try {
      const res = await candidate.connector({ ...args.baseConfig, url: candidate.url }, args.source.name);
      collectedWarnings.push(...res.warnings);
      collectedErrors.push(...res.errors);
      if (res.errors.length > 0) {
        sawError = true;
      }
      if (res.records.length > 0) {
        return {
          result: {
            ...res,
            warnings: [...res.warnings, `feed_api_fallback_used:${candidate.channel}`],
          },
          fallbackUsed: true,
          fallbackChannel: candidate.channel,
          fallbackSucceeded: true,
          allEmptyWithoutErrors: false,
          warnings: collectedWarnings,
          errors: collectedErrors,
        };
      }
    } catch (error) {
      sawError = true;
      collectedErrors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return {
    result: null,
    fallbackUsed: sawCandidate,
    fallbackChannel: args.candidates[0]?.channel ?? null,
    fallbackSucceeded: false,
    allEmptyWithoutErrors: sawCandidate && !sawError,
    warnings: collectedWarnings,
    errors: collectedErrors,
  };
}

function isResultBlocked(result: ConnectorResult, scrapeAdvisorEnabled: boolean): boolean {
  return result.records.length === 0 && (
    result.warnings.some((warning) => /^source_blocked:.*:http_403\b/i.test(String(warning)))
    || (!scrapeAdvisorEnabled && result.warnings.some((warning) => /^source_blocked:.*:status:403\b/i.test(String(warning))))
    || result.errors.some((error) => /\b(403|429|blocked)\b/i.test(String(error)))
  );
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
  const sourceSummary: JsonRecord[] = new Array(sources.length);
  const sourceIdsForDue = new Set<string>();
  const sourceConcurrency = Math.max(1, Math.min(Math.floor(args.sourceConcurrency ?? 1), 12));
  const scrapeAdvisorMinFailures = Math.max(1, Math.floor(args.scrapeAdvisorMinFailures ?? 2));
  const scrapeAdvisorMaxPerRun = Math.max(0, Math.min(10, Math.floor(args.scrapeAdvisorMaxPerRun ?? 1)));
  let scrapeAdvisorReservations = 0;

  const processSource = async (source: IngestionSource, sourceIndex: number) => {
    const started = Date.now();
    const config = asRecord(source.config);
    const signalConfig = parseSourceSignalConfig(config);
    const access = evaluateSourceAccess(source, args.sourceAccessPolicy);

    if (!access.allowed) {
      await args.logger.logStep({
        runId: args.runId,
        level: "warning",
        step: "ingestion",
        sourceId: source.id,
        message: `Source skipped (access disabled): ${source.name}`,
        payload: {
          skipReason: "source_access_disabled",
          state: access.state,
          policyId: access.policyId,
          reasonCode: access.reasonCode,
          detail: access.detail,
        },
        durationMs: Date.now() - started,
      });
      sourceSummary[sourceIndex] = {
        sourceId: source.id,
        sourceName: source.name,
        sourceType: source.sourceType,
        fetched: 0,
        ingested: 0,
        errors: [],
        warnings: [],
        skipped: true,
        durationMs: Date.now() - started,
        skipReason: "source_access_disabled",
        accessDecision: access,
      };
      return;
    }

    const terminalDisabledReason = typeof source.lastAttemptError === "string"
      && source.lastAttemptError.startsWith("source_disabled:")
      ? source.lastAttemptError
      : null;
    if (terminalDisabledReason) {
      await args.logger.logStep({
        runId: args.runId,
        level: "warning",
        step: "ingestion",
        sourceId: source.id,
        message: `Source skipped (disabled): ${source.name} (${terminalDisabledReason})`,
        payload: {
          skipReason: "source_disabled",
          sourceDisabled: true,
          sourceDisabledReason: terminalDisabledReason,
        },
        durationMs: Date.now() - started,
      });
      sourceSummary[sourceIndex] = {
        sourceId: source.id,
        sourceName: source.name,
        sourceType: source.sourceType,
        fetched: 0,
        ingested: 0,
        skippedOutOfRange: 0,
        ingestionWindow: window,
        errors: [],
        warnings: [],
        skipped: true,
        durationMs: Date.now() - started,
        skipReason: "source_disabled",
        sourceDisabled: true,
        sourceDisabledReason: terminalDisabledReason,
      };
      return;
    }

    const dueInfo = sourceIsDue(source.lastFetchedAt, source.pollingMinutes, now, source.nextAttemptAt);
    const inActiveFailureBackoff = Boolean(
      source.nextAttemptAt
      && now.getTime() < source.nextAttemptAt.getTime()
      && Number(source.consecutiveFailures ?? 0) > 0,
    );
    const shouldEnforceBackoffOnManual = inActiveFailureBackoff;
    if ((args.respectPolling && !dueInfo.due) || (!args.respectPolling && shouldEnforceBackoffOnManual)) {
      const skipReason = inActiveFailureBackoff ? "backoff" : "not_due";
      const lastFetched = source.lastFetchedAt?.toISOString() ?? "never";
      const nextDue = dueInfo.nextDue?.toISOString() ?? "unknown";
      const pauseDetail = String(source.lastAttemptError || "source blocked or unreachable").trim();
      const pausedReason = skipReason === "backoff" ? `source paused: ${pauseDetail}` : null;
      await args.logger.logStep({
        runId: args.runId,
        level: "info",
        step: "ingestion",
        sourceId: source.id,
        message: skipReason === "backoff"
          ? `Source skipped (backoff): ${source.name} (${pausedReason}, nextDueAt=${nextDue})`
          : `Source skipped (not due): ${source.name} (polling=${source.pollingMinutes}m, lastFetchedAt=${lastFetched}, nextDueAt=${nextDue})`,
        payload: {
          skipReason,
          ...(pausedReason ? { pausedReason } : {}),
          pollingMinutes: source.pollingMinutes,
          lastFetchedAt: source.lastFetchedAt?.toISOString() ?? null,
          nextDueAt: dueInfo.nextDue?.toISOString() ?? null,
        },
        durationMs: Date.now() - started,
      });
      sourceSummary[sourceIndex] = {
        sourceId: source.id,
        sourceName: source.name,
        sourceType: source.sourceType,
        ingested: 0,
        errors: [],
        warnings: [],
        skipped: true,
        durationMs: Date.now() - started,
        skipReason,
        ...(pausedReason ? { pausedReason } : {}),
        skipDetails: {
          pollingMinutes: source.pollingMinutes,
          lastFetchedAt: source.lastFetchedAt?.toISOString() ?? null,
          nextDueAt: dueInfo.nextDue?.toISOString() ?? null,
        },
      };
      return;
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

    const feedFallbackEnabled = args.feedFallbackEnabled ?? env.INGESTION_FEED_FALLBACK_ENABLED;
    const priorFailures = Math.max(0, Number(source.consecutiveFailures ?? 0));
    const hasConfiguredFallback = source.sourceType === "scrape" && hasAnyConfiguredFallbackValue(config);
    const { candidates: fallbackCandidates, rejectedUnsafe: rejectedUnsafeFallback } =
      feedFallbackEnabled && source.sourceType === "scrape"
        ? collectApprovedFallbacks(config, args.connectors)
        : { candidates: [], rejectedUnsafe: false };

    if (rejectedUnsafeFallback) {
      await args.logger.logStep({
        runId: args.runId,
        level: "warning",
        step: "ingestion",
        sourceId: source.id,
        message: `Rejected unsafe fallback URL for ${source.name}`,
        payload: {
          warning: "rejected_unsafe_fallback_url",
        },
      });
    }

    let fallbackAttempted = false;
    let fallbackUsed = false;
    let fallbackChannel: "official_api" | "official_rss" | null = null;
    let fallbackSucceeded = false;
    let result: ConnectorResult | null = null;

    if (
      feedFallbackEnabled
      && source.sourceType === "scrape"
      && priorFailures >= INGESTION_FALLBACK_IO_BUDGETS.repeatedBlockThresholdForApiFirst
      && fallbackCandidates.length > 0
    ) {
      fallbackAttempted = true;
      const fb = await tryApprovedFallbacks({
        source,
        baseConfig: config,
        candidates: fallbackCandidates,
      });
      fallbackUsed = fb.fallbackUsed;
      fallbackChannel = fb.fallbackChannel;
      fallbackSucceeded = fb.fallbackSucceeded;
      if (fb.result) {
        result = fb.result;
      } else if (fb.allEmptyWithoutErrors) {
        result = {
          records: [],
          warnings: [...fb.warnings, `feed_api_fallback_empty:${fb.fallbackChannel ?? "none"}`],
          errors: [],
        };
      } else {
        result = {
          records: [],
          warnings: [...fb.warnings, "source_blocked:feed_api_fallback_failed"],
          errors: fb.errors.length > 0 ? fb.errors : ["source_blocked:feed_api_fallback_failed"],
        };
      }
    }

    if (!result) {
      result = await loadConnectorResult({
        source,
        connectors: args.connectors,
      });
      if (
        feedFallbackEnabled
        && !fallbackAttempted
        && source.sourceType === "scrape"
        && isResultBlocked(result, Boolean(args.scrapeAdvisor))
        && fallbackCandidates.length > 0
      ) {
        fallbackAttempted = true;
        const fb = await tryApprovedFallbacks({
          source,
          baseConfig: config,
          candidates: fallbackCandidates,
        });
        fallbackUsed = fb.fallbackUsed;
        fallbackChannel = fb.fallbackChannel;
        fallbackSucceeded = fb.fallbackSucceeded;
        if (fb.result) {
          result = fb.result;
        } else if (fb.warnings.length > 0) {
          result = {
            ...result,
            warnings: [...result.warnings, ...fb.warnings],
          };
        }
      }
    }
    const unconfigured = detectUnconfiguredConnector(result.warnings);
    if (unconfigured && result.records.length === 0 && result.errors.length === 0) {
      const nextAttemptAt = source.pollingMinutes > 0
        ? new Date(now.getTime() + source.pollingMinutes * 60_000)
        : null;
      await args.persistence.recordSourceAttempt(source.id, {
        attemptedAt: now,
        nextAttemptAt,
        consecutiveFailures: 0,
        outcome: "skipped",
        error: unconfigured,
      });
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
      sourceSummary[sourceIndex] = {
        sourceId: source.id,
        sourceName: source.name,
        sourceType: source.sourceType,
        fetched: 0,
        ingested: 0,
        skippedOutOfRange: 0,
        ingestionWindow: window,
        warnings: result.warnings,
        errors: result.errors,
        skipped: true,
        durationMs: Date.now() - started,
        skipReason: "unconfigured",
        skipDetails: { warning: unconfigured },
      };
      return;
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
      const appendResult = await args.persistence.appendRawItem(rawItem);
      if (appendResult.created) {
        storedRecords += 1;
        itemsIngested += 1;
      }
    }

    const isBlockedSource = isResultBlocked(result, Boolean(args.scrapeAdvisor));
    const suppressRunErrors = isBlockedSource;
    const effectiveErrors = suppressRunErrors ? [] : result.errors;
    errorsCount += effectiveErrors.length;
    const sourceOutcome = suppressRunErrors
      ? "blocked"
      : effectiveErrors.length > 0
        ? (result.records.length > 0 ? "partial" : "failed")
        : "success";
    const consecutiveFailures = (suppressRunErrors || effectiveErrors.length > 0)
      ? priorFailures + 1
      : 0;
    const sourceDisabled = Boolean(
      suppressRunErrors
      && consecutiveFailures >= INGESTION_FALLBACK_IO_BUDGETS.repeatedBlockDisableThreshold,
    );
    const sourceDisabledReason = sourceDisabled
      ? (rejectedUnsafeFallback
        ? "source_disabled:repeated_block_unsafe_fallback_rejected"
        : fallbackUsed
          ? "source_disabled:repeated_block_feed_api_fallback_failed"
          : (hasConfiguredFallback && !feedFallbackEnabled)
            ? "source_disabled:repeated_block_fallback_disabled"
            : "source_disabled:repeated_block_without_approved_feed_or_api")
      : null;
    const retryMinutes = suppressRunErrors
      ? Math.max(source.pollingMinutes > 0 ? source.pollingMinutes : 360, 720 * Math.min(consecutiveFailures, 4))
      : effectiveErrors.length > 0
        ? sourceFailureBackoffMinutes(consecutiveFailures, source.pollingMinutes)
        : Math.max(0, source.pollingMinutes);
    const nextAttemptAt = retryMinutes > 0 ? new Date(now.getTime() + retryMinutes * 60_000) : null;
    const rawPauseReason = String(
      sourceDisabledReason
      || result.warnings.find((w) => /^source_blocked:/i.test(String(w)))
      || result.errors[0]
      || "http_403",
    ).slice(0, 1_000);
    const pausedReason = suppressRunErrors ? `source paused: ${rawPauseReason}` : null;
    await args.persistence.recordSourceAttempt(source.id, {
      attemptedAt: now,
      nextAttemptAt,
      consecutiveFailures,
      outcome: suppressRunErrors ? "blocked" : (effectiveErrors.length > 0 ? "failed" : "success"),
      error: suppressRunErrors
        ? (sourceDisabledReason || rawPauseReason)
        : effectiveErrors.length > 0 ? String(effectiveErrors[0]).slice(0, 1_000) : null,
      disabled: sourceDisabled,
      disabledReason: sourceDisabledReason,
    });
    let scrapeAdvisory: JsonRecord | null = null;
    const shouldRequestScrapeAdvice = Boolean(
      args.scrapeAdvisor
      && source.sourceType === "scrape"
      && result.errors.length > 0
      && consecutiveFailures >= scrapeAdvisorMinFailures
      && scrapeAdvisorReservations < scrapeAdvisorMaxPerRun,
    );
    if (shouldRequestScrapeAdvice && args.scrapeAdvisor) {
      scrapeAdvisorReservations += 1;
      try {
        scrapeAdvisory = await args.scrapeAdvisor.advise({
          sourceId: String(source.id),
          sourceName: source.name,
          sourceType: String(source.sourceType),
          sourceConfig: config,
          recordsCount: result.records.length,
          warnings: result.warnings,
          errors: result.errors,
          consecutiveFailures,
        }) as unknown as JsonRecord;
      } catch {
        scrapeAdvisory = {
          status: "failed",
          advisory: true,
        };
      }
    }
    sourceSummary[sourceIndex] = {
      sourceId: source.id,
      sourceName: source.name,
      sourceType: source.sourceType,
      fetched: result.records.length,
      ingested: storedRecords,
      skippedMissingPublishedAt,
      skippedOutOfRange,
      signalAcceptedCount,
      signalRejectedCount,
      signalRejectedExamples,
      ingestionWindow: window,
      warnings: result.warnings,
      errors: effectiveErrors,
      blockedReasons: suppressRunErrors ? result.errors : [],
      ...(pausedReason ? { pausedReason } : {}),
      skipped: false,
      durationMs: Date.now() - started,
      outcome: sourceOutcome,
      consecutiveFailures,
      nextAttemptAt: nextAttemptAt?.toISOString() ?? null,
      fallbackUsed,
      fallbackChannel,
      fallbackSucceeded,
      sourceDisabled,
      ...(sourceDisabledReason ? { sourceDisabledReason } : {}),
      ...(scrapeAdvisory ? { scrapeAdvisory } : {}),
    };

    const sourceConfigUpdates = asRecord(result.sourceConfigUpdates);
    if (fallbackUsed && source.sourceType === "scrape") {
      delete sourceConfigUpdates.url;
    }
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

    for (const error of effectiveErrors) {
      await args.logger.logStep({
        runId: args.runId,
        level: "error",
        step: "ingestion",
        sourceId: source.id,
        message: `[${source.name}] ${error}`,
      });
    }
    if (suppressRunErrors) {
      await args.logger.logStep({
        runId: args.runId,
        level: "warning",
        step: "ingestion",
        sourceId: source.id,
        message: `[${source.name}] ${pausedReason} (auto-backed off, not counted as run error)`,
        payload: { skipReason: "source_blocked_backoff", blocked: true, pausedReason, nextAttemptAt: nextAttemptAt?.toISOString() ?? null },
      });
    }

    if (scrapeAdvisory) {
      const completed = scrapeAdvisory.status === "completed";
      await args.logger.logStep({
        runId: args.runId,
        level: completed ? "info" : "warning",
        step: "ingestion",
        sourceId: source.id,
        message: completed
          ? `Scrape advisor completed: ${source.name}`
          : `Scrape advisor unavailable; deterministic ingestion continued: ${source.name}`,
        payload: { scrapeAdvisory },
      });
    }

    await args.logger.logStep({
      runId: args.runId,
      level: "info",
      step: "ingestion",
      sourceId: source.id,
      message: sourceOutcome === "success"
        ? `Source ingested: ${source.name}`
        : `Source completed with errors: ${source.name}`,
      payload: {
        outcome: sourceOutcome,
        errorsCount: result.errors.length,
        fetched: result.records.length,
        ingested: storedRecords,
        skippedMissingPublishedAt,
        skippedOutOfRange,
        signalAcceptedCount,
        signalRejectedCount,
        signalRejectedExamples,
        ingestionWindow: window,
        consecutiveFailures,
        nextAttemptAt: nextAttemptAt?.toISOString() ?? null,
        fallbackUsed,
        fallbackChannel,
        fallbackSucceeded,
        sourceDisabled,
        ...(sourceDisabledReason ? { sourceDisabledReason } : {}),
        ...(scrapeAdvisory ? { scrapeAdvisory } : {}),
      },
      durationMs: Date.now() - started,
    });

    if (args.requestRateLimitMs > 0) {
      await delay(args.requestRateLimitMs);
    }
  };

  let nextSourceIndex = 0;
  const workers = Array.from({ length: Math.min(sourceConcurrency, sources.length) }, async () => {
    while (true) {
      const sourceIndex = nextSourceIndex;
      nextSourceIndex += 1;
      if (sourceIndex >= sources.length) return;
      await processSource(sources[sourceIndex], sourceIndex);
    }
  });
  await Promise.all(workers);

  return {
    itemsIngested,
    errorsCount,
    sources: sourceSummary,
    sourceIdsForDue: [...sourceIdsForDue],
  };
}
