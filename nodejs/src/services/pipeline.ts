import crypto from "node:crypto";
import {
  ArticleStatus,
  RunStatus,
  RunTrigger,
} from "../domain/persistence.js";
import { ArticleModel, PipelineLogModel, PipelineRunModel, RawItemModel, SourceModel } from "../infrastructure/mongodb/models.js";
import { env } from "../config/env.js";
import { activeTraceContext, logger } from "../utils/logger.js";
import { normalizeUrl, canonicalDomain } from "../utils/url.js";
import { enrichArticle } from "./enrichment.js";
import type { PipelineOutcome, JsonRecord } from "../types/domain.js";
import { redactSensitive } from "../utils/redact.js";
import { runIngestionApplication } from "./ingestion/application.js";
import { createConfiguredScrapeAdvisor } from "./scraperAdvisor.js";
import { createDefaultIngestionConnectorRegistry } from "./ingestion/connectors.js";
import { createCanonicalEventEnvelope } from "./eventing/envelope.js";
import { eventOutboxRepository } from "./eventing/outbox.js";
import { requestDedupRunFromContentApplication } from "./content/application.js";
import {
  runContentNormalizationApplication,
  runContentEnrichmentApplication,
} from "./content/application.js";
import { publishingService } from "./publishing/index.js";
import { derivePipelineRunStatus, shouldRunContentStages } from "./pipelineStatus.js";
import { withPipelineRunTrace } from "../infrastructure/observability/pipelineRunTracing.js";
import { observePipelineRun, observePipelineStage } from "../infrastructure/observability/metrics.js";
import { pendingArticleEnrichmentFilter } from "../infrastructure/mongodb/articleEnrichmentQuery.js";
import { formatError } from "../utils/errors.js";

type IngestionLifecycleEventTopic = "news.raw.ingested" | "ingestion.completed";

const INGESTION_EVENT_CONTRACT_VERSION = 1;
const activeRunStartedAtById = new Map<string, Date>();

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
  sourceId?: string;
  payload?: JsonRecord;
  durationMs?: number;
}) {
  const { runId, level, step, message, sourceId, payload, durationMs } = args;
  const safeMessage = String(redactSensitive(message));
  const safePayload = payload ? (redactSensitive(payload) as JsonRecord) : undefined;
  const traceContext = activeTraceContext();
  if (level === "warning") {
    logger.warn({ runId, step, sourceId, payload: safePayload, durationMs, message: safeMessage }, "pipeline_step");
  } else {
    logger[level]({ runId, step, sourceId, payload: safePayload, durationMs, message: safeMessage }, "pipeline_step");
  }

  await PipelineLogModel.create({
    runId, level, step, sourceId: sourceId ?? null, message: safeMessage,
    payload: safePayload ?? null, durationMs: durationMs ?? null,
    correlationId: runId,
    traceId: traceContext?.traceId ?? null,
    spanId: traceContext?.spanId ?? null,
  });
}

async function ingestSources(runId: string, options?: { respectPolling?: boolean; sourceIds?: string[] }) {
  const connectors = createDefaultIngestionConnectorRegistry();
  const scrapeAdvisor = createConfiguredScrapeAdvisor();
  const sourceMetaById = new Map<string, { sourceName: string; sourceType: string }>();
  let eventOffset = 0;
  const aggregateId = runId;
  const correlationId = runId;
  const eventIdPrefix = `ingest_${sanitizeEventPrefixToken(runId)}_evt_`;

  const result = await runIngestionApplication({
    runId,
    lookbackDays: env.INGEST_LOOKBACK_DAYS,
    respectPolling: options?.respectPolling ?? true,
    requestRateLimitMs: Math.round(env.REQUEST_RATE_LIMIT_SECONDS * 1000),
    sourceConcurrency: env.INGEST_SOURCE_CONCURRENCY,
    feedFallbackEnabled: env.INGESTION_FEED_FALLBACK_ENABLED,
    scrapeAdvisor,
    scrapeAdvisorMinFailures: env.SCRAPER_ADVISOR_MIN_FAILURES,
    scrapeAdvisorMaxPerRun: env.SCRAPER_ADVISOR_MAX_PER_RUN,
    connectors,
    persistence: {
      async listEnabledSources() {
        const query = options?.sourceIds?.length
          ? { enabled: true, _id: { $in: [...new Set(options.sourceIds)] } }
          : { enabled: true };
        const sources = await SourceModel.find(query).sort({ priority: 1, _id: 1 }).lean() as Array<Record<string, any>>;
        if (options?.sourceIds?.length && sources.length !== new Set(options.sourceIds).size) {
          throw new Error("pipeline_sources_unavailable_at_execution");
        }
        return sources.map((source) => {
          const sourceType = String(source.sourceType || "");
          const sourceId = String(source._id);
          sourceMetaById.set(sourceId, {
            sourceName: source.name,
            sourceType,
          });
          return {
            id: sourceId,
            name: source.name,
            sourceType,
            pollingMinutes: source.pollingMinutes,
            lastFetchedAt: source.lastFetchedAt,
            lastAttemptAt: source.lastAttemptAt,
            nextAttemptAt: source.nextAttemptAt,
            consecutiveFailures: source.consecutiveFailures,
            lastAttemptOutcome: source.lastAttemptOutcome ?? null,
            lastAttemptError: source.lastAttemptError ?? null,
            config: source.config && typeof source.config === "object" ? source.config as Record<string, unknown> : {},
          };
        });
      },
      async appendRawItem(item) {
        const identity = item.externalId
          ? { sourceId: item.sourceId, externalId: item.externalId }
          : { sourceId: item.sourceId, normalizedUrl: item.normalizedUrl };
        const write = await RawItemModel.updateOne(identity, { $setOnInsert: {
          sourceId: item.sourceId, runId: item.runId, externalId: item.externalId, title: item.title,
          url: item.url, normalizedUrl: item.normalizedUrl, publishedAt: item.publishedAt,
          author: item.author, summary: item.summary, rawPayload: item.rawPayload,
        } }, { upsert: true });
        const row = await RawItemModel.findOne(identity).select({ _id: 1 }).lean() as { _id: unknown } | null;
        if (!row) throw new Error("Raw item upsert completed without a persisted row");
        if (write.upsertedCount !== 1) return { id: String(row._id), created: false };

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
              id: String(row._id),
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
        return { id: String(row._id), created: true };
      },
      async updateSourceConfig(sourceId, nextConfig) {
        const updated = await SourceModel.updateOne({ _id: sourceId }, { $set: { config: nextConfig } });
        if (updated.matchedCount !== 1) throw new Error(`Source ${sourceId} was not found.`);
      },
      async recordSourceAttempt(sourceId, attempt) {
        const updateSet: Record<string, unknown> = {
          lastAttemptAt: attempt.attemptedAt,
          nextAttemptAt: attempt.nextAttemptAt,
          consecutiveFailures: attempt.consecutiveFailures,
          lastAttemptOutcome: attempt.outcome,
          lastAttemptError: attempt.error,
        };
        if (attempt.disabled === true) {
          updateSet.enabled = false;
        }
        const updated = await SourceModel.updateOne({ _id: sourceId }, { $set: updateSet });
        if (updated.matchedCount !== 1) throw new Error(`Source ${sourceId} was not found.`);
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
          sourceId: String(sourceItem.sourceId || ""),
          sourceName: String(sourceItem.sourceName || ""),
          fetched: toNumber(sourceItem.fetched, 0),
          ingested: toNumber(sourceItem.ingested, 0),
          skipped: Boolean(sourceItem.skipped ?? false),
          skippedOutOfRange: toNumber(sourceItem.skippedOutOfRange, 0),
          skippedMissingPublishedAt: toNumber(sourceItem.skippedMissingPublishedAt, 0),
          warningsCount: Array.isArray(sourceItem.warnings) ? sourceItem.warnings.length : 0,
          errorsCount: Array.isArray(sourceItem.errors) ? sourceItem.errors.length : 0,
          fallbackUsed: Boolean(sourceItem.fallbackUsed ?? false),
          fallbackChannel: sourceItem.fallbackChannel == null ? null : String(sourceItem.fallbackChannel),
          fallbackSucceeded: Boolean(sourceItem.fallbackSucceeded ?? false),
          sourceDisabled: Boolean(sourceItem.sourceDisabled ?? false),
          sourceDisabledReason: sourceItem.sourceDisabledReason == null ? null : String(sourceItem.sourceDisabledReason),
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
        const rows = await RawItemModel.find({ runId: runKey }).sort({ _id: 1 }).lean() as Array<Record<string, any>>;
        return rows.map((row) => ({
          id: String(row._id),
          sourceId: String(row.sourceId),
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
        const row = await SourceModel.findById(sourceId).select({ tags: 1 }).lean() as { _id: unknown; tags?: string[] } | null;
        return row ? { id: String(row._id), tags: row.tags ?? [] } : null;
      },
      async createArticle(input) {
        await ArticleModel.create({
          sourceId: input.sourceId, rawItemId: input.rawItemId, ingestionRunId: input.ingestionRunId,
          title: input.title, url: input.url, normalizedUrl: input.normalizedUrl,
          canonicalDomain: input.canonicalDomain, publishedAt: input.publishedAt, author: input.author,
          summary: input.summary, language: input.language, tags: input.tags, topic: input.topic,
          status: input.status, signals: input.signals, jargonScore: input.jargonScore,
          trendPack: input.trendPack, is2026Trend: input.is2026Trend, extractedFacts: input.extractedFacts,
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
        const rows = await ArticleModel.find(pendingArticleEnrichmentFilter({
          ingestionRunId: runKey,
          status: { $ne: ArticleStatus.ignored },
        }))
          .sort({ _id: 1 }).limit(limit).select({ _id: 1 }).lean() as Array<{ _id: unknown }>;
        return rows.map((row) => ({ id: String(row._id) }));
      },
      async countArticlesStillMissingEnrichment(runKey) {
        return ArticleModel.countDocuments(pendingArticleEnrichmentFilter({
          ingestionRunId: runKey,
          status: { $ne: ArticleStatus.ignored },
        }));
      },
    },
  });
}

export type RunPipelineOptions = {
  trigger?: RunTrigger;
  forcePost?: boolean;
  outputLanguage?: "en" | "tr";
  runId?: string;
  respectPolling?: boolean;
  skipPublishing?: boolean;
  sourceIds?: string[];
};

type PipelineExecutionOptions = RunPipelineOptions & {
  runId: string;
  trigger: RunTrigger;
  onAccepted?: () => void;
};

function pipelineFailure(error: unknown, stage: string, runId: string): JsonRecord {
  const errorRecord = error && typeof error === "object" ? error as Record<string, unknown> : {};
  return {
    code: String(errorRecord.code || "pipeline_stage_failed"),
    name: error instanceof Error ? error.name : "Error",
    message: formatError(error),
    stage,
    runId,
    correlationId: runId,
    occurredAt: new Date().toISOString(),
  };
}

async function runPipelineExecution(
  options: PipelineExecutionOptions,
): Promise<PipelineOutcome> {
  const runId = options.runId;
  const trigger = options.trigger;
  const startedAt = new Date();
  const traceContext = activeTraceContext();

  await PipelineRunModel.create({
    _id: runId,
    trigger,
    status: RunStatus.running,
    startedAt,
    correlationId: runId,
    traceId: traceContext?.traceId ?? null,
  });
  activeRunStartedAtById.set(runId, startedAt);
  options.onAccepted?.();

  let ingest = { itemsIngested: 0, errorsCount: 0, sources: [] as JsonRecord[], sourceIdsForDue: [] as string[] };
  let itemsNormalized = 0;
  let duplicatesCount = 0;
  let selectedCount = 0;
  let generatedPostId: string | undefined;
  let outputLanguage: "en" | "tr" = options?.outputLanguage === "tr" ? "tr" : env.DAILY_POST_LANGUAGE;
  let editorialResult: "generated" | "reused" | "none" | "skipped" = options?.skipPublishing ? "skipped" : "none";
  let runError: string | null = null;
  let runFailure: JsonRecord | null = null;
  let activeStage = "ingestion";

  try {
    activeStage = "ingestion";
    const ingestStart = Date.now();
    if (env.VERBOSE_LOGS) {
      logger.debug({ runId, stage: "ingestion", trigger }, "pipeline_stage_started");
    }
    ingest = await ingestSources(runId, {
      respectPolling: options?.respectPolling ?? (trigger === RunTrigger.scheduled),
      sourceIds: options.sourceIds,
    });
    const ingestDurationMs = Date.now() - ingestStart;
    observePipelineStage({ stage: "ingestion", outcome: "success", durationMs: ingestDurationMs });
    await logStep({ runId, level: "info", step: "ingestion", message: "Ingestion completed", durationMs: ingestDurationMs, payload: ingest as unknown as JsonRecord });

    if (shouldRunContentStages(ingest.itemsIngested)) {
      activeStage = "normalization";
      const normalizeStart = Date.now();
      if (env.VERBOSE_LOGS) {
        logger.debug({ runId, stage: "normalization", rawItems: ingest.itemsIngested }, "pipeline_stage_started");
      }
      const normalizeStats = await normalizeRawItems(runId);
      itemsNormalized = normalizeStats.created;
      const normalizeDurationMs = Date.now() - normalizeStart;
      observePipelineStage({ stage: "normalization", outcome: "success", durationMs: normalizeDurationMs });
      await logStep({
        runId,
        level: "info",
        step: "normalization",
        message: "Normalization completed",
        durationMs: normalizeDurationMs,
        payload: normalizeStats as unknown as JsonRecord,
      });

      activeStage = "enrichment";
      const enrichStart = Date.now();
      if (env.VERBOSE_LOGS) {
        logger.debug({ runId, stage: "enrichment" }, "pipeline_stage_started");
      }
      const enrichStats = await enrichArticles(runId);
      const enrichDurationMs = Date.now() - enrichStart;
      observePipelineStage({ stage: "enrichment", outcome: "success", durationMs: enrichDurationMs });
      await logStep({
        runId,
        level: "info",
        step: "enrichment",
        message: "Enrichment completed",
        durationMs: enrichDurationMs,
        payload: enrichStats as unknown as JsonRecord,
      });

      activeStage = "dedup";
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
      const dedupDurationMs = Date.now() - dedupStart;
      observePipelineStage({ stage: "dedup", outcome: "success", durationMs: dedupDurationMs });
      await logStep({
        runId,
        level: "info",
        step: "dedup",
        message: "Dedup completed",
        durationMs: dedupDurationMs,
        payload: {
          duplicatesCount,
          dedupRunId: dedupRequest.dedupRunId,
          dedupStatus: dedupRequest.dedupStatus,
          dedupRequestedEventId: dedupRequest.requestedEventId,
        },
      });
    } else {
      for (const step of ["normalization", "enrichment", "dedup"]) {
        observePipelineStage({ stage: step, outcome: "skipped", durationMs: 0 });
        await logStep({
          runId,
          level: "info",
          step,
          message: `${step[0].toUpperCase()}${step.slice(1)} skipped: no new raw items`,
          payload: { skipReason: "no_new_raw_items", itemsIngested: ingest.itemsIngested },
        });
      }
    }

    if (options?.skipPublishing) {
      observePipelineStage({ stage: "post_generation", outcome: "skipped", durationMs: 0 });
      await logStep({
        runId,
        level: "info",
        step: "post_generation",
        message: "Post generation skipped for ingestion worker cycle",
        payload: { reason: "ingestion_worker_cycle" },
      });
    } else {
      activeStage = "post_generation";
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
      outputLanguage = publishing.outputLanguage;
      editorialResult = publishing.reusedExistingPost ? "reused" : generatedPostId ? "generated" : "none";
      const rankingDurationMs = Date.now() - rankingStart;
      if (selectedCount === 0 && !generatedPostId) {
        observePipelineStage({ stage: "post_generation", outcome: "skipped", durationMs: rankingDurationMs });
        await logStep({
          runId,
          level: "info",
          step: "post_generation",
          message: "Rank & Draft skipped: no new stories since the last run",
          durationMs: rankingDurationMs,
          payload: {
            skipReason: "no_new_stories",
            selectedCount: 0,
            minimumRequired: env.DAILY_ITEMS_MIN,
          },
        });
      } else {
        observePipelineStage({ stage: "post_generation", outcome: "success", durationMs: rankingDurationMs });
        await logStep({
          runId,
          level: "info",
          step: "post_generation",
          message: "Post generation completed",
          durationMs: rankingDurationMs,
          payload: {
            selectedCount,
            generatedPostId,
            reusedExistingPost: publishing.reusedExistingPost,
            generationProvider: publishing.generatedBy ?? (publishing.reusedExistingPost ? "existing" : null),
            fallbackReason: publishing.fallbackReason ?? null,
          },
        });
      }
    }
  } catch (error) {
    runFailure = pipelineFailure(error, activeStage, runId);
    runError = String(runFailure.message);
    logger.error({ runId, stage: activeStage, failure: runFailure }, "pipeline_execution_failed");
    await logStep({
      runId,
      level: "error",
      step: activeStage,
      message: `Pipeline failed during ${activeStage}`,
      payload: { failure: runFailure },
    });
  } finally {
    activeRunStartedAtById.delete(runId);
  }

  // For scheduled runs, keep polling cadence autonomous by marking sources fetched
  // only after the full run succeeds.
  if (!runError && trigger === RunTrigger.scheduled && ingest.sourceIdsForDue.length > 0) {
    const dueAt = new Date();
    const ids = [...new Set(ingest.sourceIdsForDue)].filter(Boolean);
    if (ids.length) {
      await SourceModel.updateMany({ _id: { $in: ids } }, { $set: { lastFetchedAt: dueAt } });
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
  const status = derivePipelineRunStatus(runError, ingest.errorsCount);
  const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
  await PipelineRunModel.updateOne({ _id: runId }, { $set: {
      status,
      finishedAt,
      durationMs,
      itemsIngested: ingest.itemsIngested,
      itemsNormalized,
      duplicatesCount,
      errorsCount: ingest.errorsCount + (runError ? 1 : 0),
      selectedCount,
      summary: {
        sources: ingest.sources,
        generatedPostId,
        error: runError,
        failure: runFailure,
        outputLanguage,
      },
    } },
  );

  observePipelineRun({
    status,
    trigger,
    durationMs,
    itemsIngested: ingest.itemsIngested,
    itemsNormalized,
    duplicatesCount,
    selectedCount,
    errorsCount: ingest.errorsCount + (runError ? 1 : 0),
    outputLanguage,
    editorialResult,
    sources: ingest.sources,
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

export async function runPipeline(options?: RunPipelineOptions): Promise<PipelineOutcome> {
  const runId = options?.runId || crypto.randomUUID();
  const trigger = options?.trigger || RunTrigger.manual;
  return withPipelineRunTrace(
    { runId, trigger, correlationId: runId },
    () => runPipelineExecution({ ...options, runId, trigger }),
  );
}

export async function runPipelineWithAcceptance(
  options: RunPipelineOptions,
  onAccepted: () => void,
): Promise<PipelineOutcome> {
  const runId = options.runId || crypto.randomUUID();
  const trigger = options.trigger || RunTrigger.manual;
  return withPipelineRunTrace(
    { runId, trigger, correlationId: runId },
    () => runPipelineExecution({ ...options, runId, trigger, onAccepted }),
  );
}

async function markUnexpectedAsyncPipelineFailure(runId: string, trigger: RunTrigger, error: unknown) {
  const failure = pipelineFailure(error, "finalization", runId);
  logger.error({ runId, trigger, failure }, "pipeline_async_execution_unhandled_failure");
  const finishedAt = new Date();
  try {
    const trackedStart = activeRunStartedAtById.get(runId);
    const existing = trackedStart
      ? { startedAt: trackedStart }
      : await PipelineRunModel.findById(runId).select({ startedAt: 1 }).lean() as { startedAt?: Date } | null;
    const startedMs = existing?.startedAt ? new Date(existing.startedAt).getTime() : finishedAt.getTime();
    const durationMs = Number.isFinite(startedMs) ? Math.max(0, finishedAt.getTime() - startedMs) : 0;
    const update = await PipelineRunModel.updateOne(
      { _id: runId, status: RunStatus.running },
      { $set: {
          status: RunStatus.failed,
          finishedAt,
          durationMs,
          errorsCount: 1,
          summary: { error: failure.message, failure },
        } },
    );
    if (update.modifiedCount > 0) {
      await logStep({
        runId,
        level: "error",
        step: "finalization",
        message: "Pipeline stopped after an unexpected asynchronous failure",
        durationMs,
        payload: { failure },
      });
    }
  } catch (persistenceError) {
    logger.error(
      { runId, trigger, failure, persistenceError: formatError(persistenceError) },
      "pipeline_async_failure_persistence_failed",
    );
  } finally {
    activeRunStartedAtById.delete(runId);
  }
}

export async function startPipelineRunAsync(options?: RunPipelineOptions): Promise<PipelineOutcome> {
  const runId = options?.runId || crypto.randomUUID();
  const trigger = options?.trigger || RunTrigger.manual;
  let accepted = false;
  let resolveAccepted!: () => void;
  let rejectAccepted!: (error: unknown) => void;
  const acceptance = new Promise<void>((resolve, reject) => {
    resolveAccepted = resolve;
    rejectAccepted = reject;
  });

  const execution = withPipelineRunTrace(
    { runId, trigger, correlationId: runId },
    () => runPipelineExecution({
      ...options,
      runId,
      trigger,
      onAccepted: () => {
        accepted = true;
        resolveAccepted();
      },
    }),
  );

  void execution.catch(async (error) => {
    if (!accepted) {
      rejectAccepted(error);
      return;
    }
    await markUnexpectedAsyncPipelineFailure(runId, trigger, error);
  });

  // Do not acknowledge the command until the authoritative run record exists.
  await acceptance;
  return {
    runId,
    status: RunStatus.running,
    itemsIngested: 0,
    itemsNormalized: 0,
    duplicatesCount: 0,
    selectedCount: 0,
    errorsCount: 0,
  };
}

export async function markSourcesFetchedForRun(runId: string, reason: string) {
  const run = await PipelineRunModel.findById(runId).select({ summary: 1 }).lean() as { _id: string; summary?: Record<string, unknown> } | null;
  if (!run) {
    return { updated: 0, sourceIds: [] as string[], dueAt: null as string | null };
  }

  const summary = run.summary ?? {};
  const rawSources = Array.isArray((summary as any).sources) ? ((summary as any).sources as any[]) : [];
  const sourceIds = [...new Set(
    rawSources
      .filter((item) => item && item.skipped !== true)
      .map((item) => String(item.sourceId || ""))
      .filter(Boolean),
  )];

  if (!sourceIds.length) {
    return { updated: 0, sourceIds: [] as string[], dueAt: null as string | null };
  }

  const dueAt = new Date();
  const result = await SourceModel.updateMany({ _id: { $in: sourceIds } }, { $set: { lastFetchedAt: dueAt } });

  await PipelineLogModel.create({
    runId, level: "info", step: "ingestion", message: "Source due timestamp updated after newsletter approval",
    payload: { sourceIds, dueAt: dueAt.toISOString(), reason },
  });

  return { updated: result.modifiedCount, sourceIds, dueAt: dueAt.toISOString() };
}

export async function recoverActiveRunsOnShutdown() {
  const runIds = [...activeRunStartedAtById.keys()];
  if (!runIds.length) return { recovered: 0, runIds: [] as string[] };
  const finishedAt = new Date();
  const recoveredIds: string[] = [];
  for (const runId of runIds) {
    const startedAt = activeRunStartedAtById.get(runId) ?? finishedAt;
    const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
    const failure = {
      code: "pipeline_interrupted_on_shutdown",
      name: "PipelineInterruptedError",
      message: "Pipeline interrupted (process shutdown/restart) before completion.",
      stage: "run",
      runId,
      correlationId: runId,
      occurredAt: finishedAt.toISOString(),
    };
    const [itemsIngested, itemsNormalized, selectedCount] = await Promise.all([
      RawItemModel.countDocuments({ runId }),
      ArticleModel.countDocuments({ ingestionRunId: runId }),
      ArticleModel.countDocuments({ ingestionRunId: runId, status: ArticleStatus.selected }),
    ]);
    const update = await PipelineRunModel.updateOne(
      { _id: runId, status: RunStatus.running },
      { $set: {
          status: RunStatus.failed,
          finishedAt,
          durationMs,
          itemsIngested,
          itemsNormalized,
          selectedCount,
          errorsCount: 1,
          summary: {
            error: failure.message,
            failure,
            recoveredAt: finishedAt.toISOString(),
            recoveryReason: "interrupted_on_shutdown",
          },
        } },
    );
    if (update.modifiedCount > 0) {
      await PipelineLogModel.create({
        runId,
        level: "error",
        step: "run",
        message: "Run marked failed on graceful process shutdown.",
        durationMs,
        payload: {
          failureCode: failure.code,
          recoveryReason: "interrupted_on_shutdown",
          recoveredAt: finishedAt.toISOString(),
          itemsIngested,
          itemsNormalized,
          selectedCount,
        },
      });
      recoveredIds.push(runId);
    }
    activeRunStartedAtById.delete(runId);
  }
  return { recovered: recoveredIds.length, runIds: recoveredIds };
}

export async function recoverStalePipelineRuns(args?: { staleMinutes?: number; includeRecent?: boolean }) {
  const staleMinutes = Math.max(1, Math.min(Number(args?.staleMinutes ?? env.PIPELINE_STALE_RUN_MINUTES), 24 * 60));
  const includeRecent = Boolean(args?.includeRecent);
  const cutoff = new Date(Date.now() - staleMinutes * 60_000);
  const filter = includeRecent
    ? { status: RunStatus.running }
    : { status: RunStatus.running, startedAt: { $lt: cutoff } };
  const staleRuns = await PipelineRunModel.find(filter)
    .select({ _id: 1, startedAt: 1, errorsCount: 1, summary: 1 }).lean() as Array<Record<string, any>>;

  if (!staleRuns.length) {
    return { recovered: 0, staleMinutes, runIds: [] as string[] };
  }

  const finishedAt = new Date();
  const recoveredIds: string[] = [];

  for (const stale of staleRuns) {
    const [itemsIngested, itemsNormalized, selectedCount] = await Promise.all([
      RawItemModel.countDocuments({ runId: stale._id }),
      ArticleModel.countDocuments({ ingestionRunId: stale._id }),
      ArticleModel.countDocuments({ ingestionRunId: stale._id, status: ArticleStatus.selected }),
    ]);

    const startedMs = stale.startedAt ? new Date(stale.startedAt).getTime() : finishedAt.getTime();
    const durationMs = Number.isFinite(startedMs) ? Math.max(0, finishedAt.getTime() - startedMs) : 0;
    const failureCode = includeRecent ? "pipeline_interrupted_on_restart" : "pipeline_stale_running_run";
    const recoveryReason = includeRecent ? "interrupted_on_restart" : "stale_running_run";
    const failure = {
      code: failureCode,
      name: "PipelineInterruptedError",
      message: "Pipeline interrupted (process restart/shutdown) before completion.",
      stage: "run",
      runId: String(stale._id),
      correlationId: String(stale._id),
      occurredAt: finishedAt.toISOString(),
    };
    const existingSummary = stale.summary && typeof stale.summary === "object" ? stale.summary as Record<string, unknown> : {};
    const summary = {
      ...existingSummary,
      error: failure.message,
      failure,
      recoveredAt: finishedAt.toISOString(),
      recoveryReason,
    };

    await PipelineRunModel.updateOne({ _id: stale._id, status: RunStatus.running }, { $set: {
        status: RunStatus.failed,
        finishedAt,
        durationMs,
        itemsIngested,
        itemsNormalized,
        selectedCount,
        errorsCount: Math.max(1, stale.errorsCount),
        summary,
      } },
    );

    await PipelineLogModel.create({
        runId: stale._id, level: "error", step: "run",
        message: "Run auto-recovered as failed after process restart or stale running state detected on startup.",
        durationMs,
        payload: {
          failureCode,
          recoveryReason,
          staleMinutes,
          recoveredAt: finishedAt.toISOString(),
          itemsIngested,
          itemsNormalized,
          selectedCount,
        },
    });
    recoveredIds.push(String(stale._id));
  }

  return { recovered: recoveredIds.length, staleMinutes, runIds: recoveredIds };
}
