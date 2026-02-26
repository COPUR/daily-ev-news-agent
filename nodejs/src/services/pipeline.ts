import crypto from "node:crypto";
import {
  ArticleStatus,
  RunStatus,
  RunTrigger,
} from "@prisma/client";
import { prisma } from "../db/client.js";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { normalizeUrl, canonicalDomain } from "../utils/url.js";
import { stringifyJson, parseJson } from "../utils/json.js";
import { enrichArticle } from "./enrichment.js";
import type { PipelineOutcome, JsonRecord } from "../types/domain.js";
import { redactSensitive } from "../utils/redact.js";
import { runIngestionApplication } from "./ingestion/application.js";
import { createDefaultIngestionConnectorRegistry } from "./ingestion/connectors.js";
import { createCanonicalEventEnvelope } from "./eventing/envelope.js";
import { eventOutboxRepository } from "./eventing/outbox.js";
import { requestDedupRunFromContentApplication } from "./content/application.js";
import {
  runContentNormalizationApplication,
  runContentEnrichmentApplication,
} from "./content/application.js";
import { publishingService } from "./publishing/index.js";

type IngestionLifecycleEventTopic = "news.raw.ingested" | "ingestion.completed";

const INGESTION_EVENT_CONTRACT_VERSION = 1;

function sanitizeEventPrefixToken(raw: unknown): string {
  const normalized = String(raw || "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  return normalized || "run";
}

async function enqueueIngestionLifecycleEvent(args: {
  topic: IngestionLifecycleEventTopic;
  key: string;
  payload: Record<string, unknown>;
  offset: number;
  aggregateId: string;
  correlationId: string;
  eventIdPrefix: string;
}) {
  if (!env.EVENT_OUTBOX_ENABLED) return;

  const envelope = createCanonicalEventEnvelope<Record<string, unknown>, IngestionLifecycleEventTopic>({
    topic: args.topic,
    key: args.key,
    payload: args.payload,
    offset: args.offset,
    aggregateId: args.aggregateId,
    correlationId: args.correlationId,
    version: INGESTION_EVENT_CONTRACT_VERSION,
    eventIdPrefix: args.eventIdPrefix,
  });

  try {
    await eventOutboxRepository.enqueue(envelope, {
      source: "pipeline.ingestion",
    });
  } catch (error) {
    const context = {
      topic: args.topic,
      key: args.key,
      runId: args.correlationId,
      eventId: envelope.eventId,
      error: error instanceof Error ? error.message : String(error),
    };
    if (env.EVENT_OUTBOX_STRICT) {
      logger.error(context, "pipeline_ingestion_event_outbox_enqueue_failed");
      throw error;
    }
    logger.warn(context, "pipeline_ingestion_event_outbox_enqueue_failed");
  }
}

function toNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

async function logStep(args: {
  runId: string;
  level: "info" | "warning" | "error";
  step: string;
  message: string;
  sourceId?: number;
  payload?: JsonRecord;
  durationMs?: number;
}) {
  const { runId, level, step, message, sourceId, payload, durationMs } = args;
  const safeMessage = String(redactSensitive(message));
  const safePayload = payload ? (redactSensitive(payload) as JsonRecord) : undefined;
  if (level === "warning") {
    logger.warn({ runId, step, sourceId, payload: safePayload, durationMs, message: safeMessage }, "pipeline_step");
  } else {
    logger[level]({ runId, step, sourceId, payload: safePayload, durationMs, message: safeMessage }, "pipeline_step");
  }

  await prisma.pipelineLog.create({
    data: {
      runId,
      level,
      step,
      sourceId: sourceId ?? null,
      message: safeMessage,
      payloadJson: safePayload ? stringifyJson(safePayload) : null,
      durationMs: durationMs ?? null,
    },
  });
}

async function ingestSources(runId: string, options?: { respectPolling?: boolean }) {
  const connectors = createDefaultIngestionConnectorRegistry();
  const sourceMetaById = new Map<number, { sourceName: string; sourceType: string }>();
  let eventOffset = 0;
  const aggregateId = runId;
  const correlationId = runId;
  const eventIdPrefix = `ingest_${sanitizeEventPrefixToken(runId)}_evt_`;

  const result = await runIngestionApplication({
    runId,
    lookbackDays: env.INGEST_LOOKBACK_DAYS,
    respectPolling: options?.respectPolling ?? true,
    requestRateLimitMs: Math.round(env.REQUEST_RATE_LIMIT_SECONDS * 1000),
    connectors,
    persistence: {
      async listEnabledSources() {
        const sources = await prisma.source.findMany({
          where: { enabled: true },
          orderBy: [{ priority: "asc" }, { id: "asc" }],
        });
        return sources.map((source) => {
          const sourceType = String(source.sourceType || "");
          sourceMetaById.set(source.id, {
            sourceName: source.name,
            sourceType,
          });
          return {
            id: source.id,
            name: source.name,
            sourceType,
            pollingMinutes: source.pollingMinutes,
            lastFetchedAt: source.lastFetchedAt,
            config: parseJson<Record<string, unknown>>(source.configJson, {}),
          };
        });
      },
      async appendRawItem(item) {
        const created = await prisma.rawItem.create({
          data: {
            sourceId: item.sourceId,
            runId: item.runId,
            externalId: item.externalId,
            title: item.title,
            url: item.url,
            normalizedUrl: item.normalizedUrl,
            publishedAt: item.publishedAt,
            author: item.author,
            summary: item.summary,
            rawPayload: stringifyJson(item.rawPayload),
          },
        });

        const sourceMeta = sourceMetaById.get(item.sourceId);
        const signalRaw = item.rawPayload?.signal;
        const signal =
          signalRaw && typeof signalRaw === "object" && !Array.isArray(signalRaw)
            ? (signalRaw as Record<string, unknown>)
            : null;

        eventOffset += 1;
        await enqueueIngestionLifecycleEvent({
          topic: "news.raw.ingested",
          key: `source:${item.sourceId}`,
          offset: eventOffset,
          aggregateId,
          correlationId,
          eventIdPrefix,
          payload: {
            contractVersion: INGESTION_EVENT_CONTRACT_VERSION,
            runId: item.runId,
            source: {
              sourceId: item.sourceId,
              sourceName: sourceMeta?.sourceName ?? null,
              sourceType: sourceMeta?.sourceType ?? null,
            },
            rawItem: {
              id: created.id,
              externalId: item.externalId,
              title: item.title,
              url: item.url,
              normalizedUrl: item.normalizedUrl,
              publishedAt: item.publishedAt.toISOString(),
              author: item.author,
            },
            signal: signal
              ? {
                  accepted: Boolean(signal.accepted ?? true),
                  signalScore: toNumber(signal.signalScore, 0),
                  jargonScore: toNumber(signal.jargonScore, 0),
                  trendPack: signal.trendPack == null ? null : String(signal.trendPack),
                  is2026Trend: Boolean(signal.is2026Trend ?? false),
                  skipReason: signal.skipReason == null ? null : String(signal.skipReason),
                  minSignalScore: toNumber(signal.minSignalScore, 0),
                }
              : null,
          },
        });
      },
      async updateSourceConfig(sourceId, nextConfig) {
        await prisma.source.update({
          where: { id: sourceId },
          data: {
            configJson: stringifyJson(nextConfig),
          },
        });
      },
    },
    logger: {
      async logStep(args) {
        await logStep(args);
      },
    },
    normalizeUrl: (rawUrl: string) => normalizeUrl(rawUrl) || rawUrl,
  });

  eventOffset += 1;
  await enqueueIngestionLifecycleEvent({
    topic: "ingestion.completed",
    key: runId,
    offset: eventOffset,
    aggregateId,
    correlationId,
    eventIdPrefix,
    payload: {
      contractVersion: INGESTION_EVENT_CONTRACT_VERSION,
      runId,
      lookbackDays: env.INGEST_LOOKBACK_DAYS,
      respectPolling: options?.respectPolling ?? true,
      itemsIngested: result.itemsIngested,
      errorsCount: result.errorsCount,
      sourceIdsForDue: result.sourceIdsForDue,
      sourceCount: result.sources.length,
      sourceStats: result.sources.map((item) => {
        const sourceItem = (item || {}) as Record<string, unknown>;
        return {
          sourceId: toNumber(sourceItem.sourceId, 0),
          sourceName: String(sourceItem.sourceName || ""),
          fetched: toNumber(sourceItem.fetched, 0),
          ingested: toNumber(sourceItem.ingested, 0),
          skipped: Boolean(sourceItem.skipped ?? false),
          skippedOutOfRange: toNumber(sourceItem.skippedOutOfRange, 0),
          skippedMissingPublishedAt: toNumber(sourceItem.skippedMissingPublishedAt, 0),
          warningsCount: Array.isArray(sourceItem.warnings) ? sourceItem.warnings.length : 0,
          errorsCount: Array.isArray(sourceItem.errors) ? sourceItem.errors.length : 0,
        };
      }),
    },
  });

  return result;
}

async function normalizeRawItems(runId: string) {
  return runContentNormalizationApplication({
    runId,
    canonicalDomain,
    persistence: {
      async listRawItemsByRunId(runKey) {
        const rows = await prisma.rawItem.findMany({
          where: { runId: runKey },
          orderBy: { id: "asc" },
        });
        return rows.map((row) => ({
          id: row.id,
          sourceId: row.sourceId,
          title: row.title,
          url: row.url,
          normalizedUrl: row.normalizedUrl,
          publishedAt: row.publishedAt,
          author: row.author,
          summary: row.summary,
          rawPayload: row.rawPayload,
        }));
      },
      async loadSource(sourceId) {
        const row = await prisma.source.findUnique({
          where: { id: sourceId },
          select: {
            id: true,
            tagsJson: true,
          },
        });
        return row ? { id: row.id, tagsJson: row.tagsJson } : null;
      },
      async createArticle(input) {
        await prisma.article.create({
          data: {
            sourceId: input.sourceId,
            rawItemId: input.rawItemId,
            title: input.title,
            url: input.url,
            normalizedUrl: input.normalizedUrl,
            canonicalDomain: input.canonicalDomain,
            publishedAt: input.publishedAt,
            author: input.author,
            summary: input.summary,
            language: input.language,
            tagsJson: input.tagsJson,
            topic: input.topic,
            status: input.status,
            signalsJson: input.signalsJson,
            jargonScore: input.jargonScore,
            trendPack: input.trendPack,
            is2026Trend: input.is2026Trend,
            extractedFactsJson: input.extractedFactsJson,
          },
        });
      },
    },
  });
}

async function enrichArticles(runId: string) {
  return runContentEnrichmentApplication({
    runId,
    limit: env.ENRICH_MAX_PER_RUN,
    concurrency: env.ENRICH_CONCURRENCY,
    enricher: {
      async enrichArticle(articleId) {
        await enrichArticle(articleId);
      },
    },
    persistence: {
      async listArticlesForEnrichment(runKey, limit) {
        const rows = await prisma.article.findMany({
          where: { rawItem: { runId: runKey }, fullText: null, status: { not: ArticleStatus.ignored } },
          orderBy: { id: "asc" },
          take: limit,
          select: { id: true },
        });
        return rows.map((row) => ({ id: row.id }));
      },
      async countArticlesStillMissingFullText(runKey) {
        return prisma.article.count({
          where: { rawItem: { runId: runKey }, fullText: null, status: { not: ArticleStatus.ignored } },
        });
      },
    },
  });
}

export async function runPipeline(options?: {
  trigger?: RunTrigger;
  forcePost?: boolean;
  outputLanguage?: "en" | "tr";
  runId?: string;
  respectPolling?: boolean;
}): Promise<PipelineOutcome> {
  const runId = options?.runId || crypto.randomUUID();
  const trigger = options?.trigger || RunTrigger.manual;
  const startedAt = new Date();

  await prisma.pipelineRun.create({
    data: {
      id: runId,
      trigger,
      status: RunStatus.running,
      startedAt,
    },
  });

  let ingest = { itemsIngested: 0, errorsCount: 0, sources: [] as JsonRecord[], sourceIdsForDue: [] as number[] };
  let itemsNormalized = 0;
  let duplicatesCount = 0;
  let selectedCount = 0;
  let generatedPostId: number | undefined;
  let runError: string | null = null;

  try {
    const ingestStart = Date.now();
    if (env.VERBOSE_LOGS) {
      logger.debug({ runId, stage: "ingestion", trigger }, "pipeline_stage_started");
    }
    ingest = await ingestSources(runId, {
      respectPolling: options?.respectPolling ?? (trigger === RunTrigger.scheduled),
    });
    await logStep({ runId, level: "info", step: "ingestion", message: "Ingestion completed", durationMs: Date.now() - ingestStart, payload: ingest as unknown as JsonRecord });

    const normalizeStart = Date.now();
    if (env.VERBOSE_LOGS) {
      logger.debug({ runId, stage: "normalization", rawItems: ingest.itemsIngested }, "pipeline_stage_started");
    }
    const normalizeStats = await normalizeRawItems(runId);
    itemsNormalized = normalizeStats.created;
    await logStep({
      runId,
      level: "info",
      step: "normalization",
      message: "Normalization completed",
      durationMs: Date.now() - normalizeStart,
      payload: normalizeStats as unknown as JsonRecord,
    });

    const enrichStart = Date.now();
    if (env.VERBOSE_LOGS) {
      logger.debug({ runId, stage: "enrichment" }, "pipeline_stage_started");
    }
    const enrichStats = await enrichArticles(runId);
    await logStep({
      runId,
      level: "info",
      step: "enrichment",
      message: "Enrichment completed",
      durationMs: Date.now() - enrichStart,
      payload: enrichStats as unknown as JsonRecord,
    });

    const dedupStart = Date.now();
    if (env.VERBOSE_LOGS) {
      logger.debug({ runId, stage: "dedup", lookbackDays: env.INGEST_LOOKBACK_DAYS }, "pipeline_stage_started");
    }
    const dedupRequest = await requestDedupRunFromContentApplication({
      runId,
      days: env.INGEST_LOOKBACK_DAYS,
      trigger: "pipeline",
      runner: {
        async runRecent(days, options) {
          const { dedupEngineService } = await import("./dedupEngine/index.js");
          return dedupEngineService.runRecent(days, options);
        },
      },
    });
    duplicatesCount = dedupRequest.duplicatesCount;
    await logStep({
      runId,
      level: "info",
      step: "dedup",
      message: "Dedup completed",
      durationMs: Date.now() - dedupStart,
      payload: {
        duplicatesCount,
        dedupRunId: dedupRequest.dedupRunId,
        dedupStatus: dedupRequest.dedupStatus,
        dedupRequestedEventId: dedupRequest.requestedEventId,
      },
    });

    const rankingStart = Date.now();
    if (env.VERBOSE_LOGS) {
      logger.debug({ runId, stage: "post_generation", forcePost: Boolean(options?.forcePost) }, "pipeline_stage_started");
    }
    const publishing = await publishingService().runDailyPublishing({
      runId,
      forcePost: Boolean(options?.forcePost),
      lookbackDays: env.INGEST_LOOKBACK_DAYS,
      dailyItemsMin: env.DAILY_ITEMS_MIN,
      dailyItemsMax: env.DAILY_ITEMS_MAX,
      dailyItemsTarget: env.DAILY_ITEMS,
      outputLanguage: options?.outputLanguage,
    });
    selectedCount = publishing.selectedCount;
    generatedPostId = publishing.generatedPostId;
    await logStep({
      runId,
      level: "info",
      step: "post_generation",
      message: "Post generation completed",
      durationMs: Date.now() - rankingStart,
      payload: {
        selectedCount,
        generatedPostId,
        reusedExistingPost: publishing.reusedExistingPost,
      },
    });
  } catch (error) {
    runError = String(error);
    await logStep({ runId, level: "error", step: "run", message: "Pipeline failed", payload: { error: runError } });
  }

  // For scheduled runs, keep polling cadence autonomous by marking sources fetched
  // only after the full run succeeds.
  if (!runError && trigger === RunTrigger.scheduled && ingest.sourceIdsForDue.length > 0) {
    const dueAt = new Date();
    const ids = [...new Set(ingest.sourceIdsForDue)].filter((id) => Number.isFinite(id) && id > 0);
    if (ids.length) {
      await prisma.source.updateMany({
        where: { id: { in: ids } },
        data: { lastFetchedAt: dueAt },
      });
      await logStep({
        runId,
        level: "info",
        step: "ingestion",
        message: "Source due timestamp updated after successful scheduled run",
        payload: { sourceIds: ids, dueAt: dueAt.toISOString(), reason: "scheduled_run_success" },
      });
    }
  }

  const finishedAt = new Date();
  const status = runError ? RunStatus.failed : RunStatus.success;
  await prisma.pipelineRun.update({
    where: { id: runId },
    data: {
      status,
      finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      itemsIngested: ingest.itemsIngested,
      itemsNormalized,
      duplicatesCount,
      errorsCount: ingest.errorsCount + (runError ? 1 : 0),
      selectedCount,
      summaryJson: stringifyJson({
        sources: ingest.sources,
        generatedPostId,
        error: runError,
        outputLanguage: "en",
      }),
    },
  });

  return {
    runId,
    status,
    itemsIngested: ingest.itemsIngested,
    itemsNormalized,
    duplicatesCount,
    selectedCount,
    errorsCount: ingest.errorsCount + (runError ? 1 : 0),
    generatedPostId,
  };
}

export async function markSourcesFetchedForRun(runId: string, reason: string) {
  const run = await prisma.pipelineRun.findUnique({
    where: { id: runId },
    select: { id: true, summaryJson: true },
  });
  if (!run) {
    return { updated: 0, sourceIds: [] as number[], dueAt: null as string | null };
  }

  const summary = parseJson<Record<string, unknown>>(run.summaryJson, {});
  const rawSources = Array.isArray((summary as any).sources) ? ((summary as any).sources as any[]) : [];
  const sourceIds = [...new Set(
    rawSources
      .filter((item) => item && item.skipped !== true)
      .map((item) => Number(item.sourceId))
      .filter((id) => Number.isFinite(id) && id > 0),
  )];

  if (!sourceIds.length) {
    return { updated: 0, sourceIds: [] as number[], dueAt: null as string | null };
  }

  const dueAt = new Date();
  const result = await prisma.source.updateMany({
    where: { id: { in: sourceIds } },
    data: { lastFetchedAt: dueAt },
  });

  await prisma.pipelineLog.create({
    data: {
      runId,
      level: "info",
      step: "ingestion",
      message: "Source due timestamp updated after newsletter approval",
      payloadJson: stringifyJson({
        sourceIds,
        dueAt: dueAt.toISOString(),
        reason,
      }),
    },
  });

  return { updated: result.count, sourceIds, dueAt: dueAt.toISOString() };
}

export async function recoverStalePipelineRuns(args?: { staleMinutes?: number }) {
  const staleMinutes = Math.max(1, Math.min(Number(args?.staleMinutes ?? env.PIPELINE_STALE_RUN_MINUTES), 24 * 60));
  const cutoff = new Date(Date.now() - staleMinutes * 60_000);
  const staleRuns = await prisma.pipelineRun.findMany({
    where: {
      status: RunStatus.running,
      startedAt: { lt: cutoff },
    },
    select: {
      id: true,
      startedAt: true,
      errorsCount: true,
      summaryJson: true,
    },
  });

  if (!staleRuns.length) {
    return { recovered: 0, staleMinutes, runIds: [] as string[] };
  }

  const finishedAt = new Date();
  const recoveredIds: string[] = [];

  for (const stale of staleRuns) {
    const [itemsIngested, itemsNormalized, selectedCount] = await Promise.all([
      prisma.rawItem.count({ where: { runId: stale.id } }),
      prisma.article.count({ where: { rawItem: { runId: stale.id } } }),
      prisma.article.count({ where: { rawItem: { runId: stale.id }, status: ArticleStatus.selected } }),
    ]);

    const existingSummary = parseJson<Record<string, unknown>>(stale.summaryJson, {});
    const summary = {
      ...existingSummary,
      error: "Pipeline interrupted (process restart/shutdown) before completion.",
      recoveredAt: finishedAt.toISOString(),
      recoveryReason: "stale_running_run",
    };

    await prisma.pipelineRun.update({
      where: { id: stale.id },
      data: {
        status: RunStatus.failed,
        finishedAt,
        durationMs: Math.max(0, finishedAt.getTime() - stale.startedAt.getTime()),
        itemsIngested,
        itemsNormalized,
        selectedCount,
        errorsCount: Math.max(1, stale.errorsCount),
        summaryJson: stringifyJson(summary),
      },
    });

    await prisma.pipelineLog.create({
      data: {
        runId: stale.id,
        level: "error",
        step: "run",
        message: "Run auto-recovered as failed after stale running state detected on startup.",
        payloadJson: stringifyJson({
          recoveryReason: "stale_running_run",
          staleMinutes,
          recoveredAt: finishedAt.toISOString(),
          itemsIngested,
          itemsNormalized,
          selectedCount,
        }),
      },
    });
    recoveredIds.push(stale.id);
  }

  return { recovered: recoveredIds.length, staleMinutes, runIds: recoveredIds };
}
