import crypto from "node:crypto";
import {
  ArticleStatus,
  RunStatus,
  RunTrigger,
  SourceType,
  Topic,
  type Article,
  type Prisma,
} from "@prisma/client";
import { prisma } from "../db/client.js";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { normalizeUrl, canonicalDomain } from "../utils/url.js";
import { stringifyJson, parseJson } from "../utils/json.js";
import { fetchRss } from "./connectors/rss.js";
import { fetchScrape } from "./connectors/scrape.js";
import { fetchX } from "./connectors/x.js";
import { fetchGrok } from "./connectors/grok.js";
import { enrichArticle } from "./enrichment.js";
import { deduplicateRecent } from "./dedup.js";
import { selectTopArticles, scoreArticle } from "./ranking.js";
import { generateDailyPost } from "./postGeneration.js";
import { newsletterStore } from "./newsletterStore.js";
import type { CitationReference, PipelineOutcome, JsonRecord } from "../types/domain.js";
import { redactSensitive } from "../utils/redact.js";
import { evaluate2026Signal, parseSourceSignalConfig } from "./taxonomy.js";
import { coercePublishedAt, ingestionWindowBoundsUtc, ingestionWindowUtc, isWithinIngestionWindow } from "./newsDatePolicy.js";

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function topicFromTags(tags: string[]): Topic {
  const set = new Set(tags.map((item) => item.toLowerCase()));
  if (["av", "autonomous", "self-driving", "otonom"].some((keyword) => set.has(keyword))) return Topic.AV;
  if (["vehicle software", "vehicle_software", "ota"].some((keyword) => set.has(keyword))) return Topic.VEHICLE_SOFTWARE;
  if (["bms", "battery management system", "batarya yönetim sistemi", "batarya yonetim sistemi"].some((keyword) => set.has(keyword))) return Topic.BMS;
  if (["battery", "batteries", "batarya"].some((keyword) => set.has(keyword))) return Topic.BATTERY;
  if (["sdv", "software-defined vehicle"].some((keyword) => set.has(keyword))) return Topic.SDV;
  if (["ev", "electric"].some((keyword) => set.has(keyword))) return Topic.EV;
  return Topic.OTHER;
}

function sourceIsDue(lastFetchedAt: Date | null, pollingMinutes: number): { due: boolean; nextDue?: Date } {
  if (pollingMinutes <= 0 || !lastFetchedAt) {
    return { due: true };
  }
  const nextDue = new Date(lastFetchedAt.getTime() + pollingMinutes * 60_000);
  return { due: Date.now() >= nextDue.getTime(), nextDue };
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

type RawSignalSnapshot = {
  signalScore: number;
  jargonScore: number;
  trendPack: string | null;
  is2026Trend: boolean;
  accepted: boolean;
  skipReason: string | null;
  minSignalScore: number;
  signalsJson: Record<string, unknown> | null;
};

function toNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readRawSignalSnapshot(rawPayload: string | null | undefined): RawSignalSnapshot | null {
  const payload = parseJson<Record<string, unknown>>(rawPayload, {});
  const signalRaw = payload.signal;
  if (!signalRaw || typeof signalRaw !== "object") {
    return null;
  }
  const signal = signalRaw as Record<string, unknown>;
  const accepted = Boolean(signal.accepted ?? true);
  const is2026Trend = Boolean(signal.is2026Trend ?? false);
  const trendPack = signal.trendPack == null ? null : String(signal.trendPack);
  const skipReason = signal.skipReason == null ? null : String(signal.skipReason);
  const signalsJsonRaw = signal.signalsJson;
  const signalsJson =
    signalsJsonRaw && typeof signalsJsonRaw === "object" && !Array.isArray(signalsJsonRaw)
      ? (signalsJsonRaw as Record<string, unknown>)
      : null;
  return {
    signalScore: toNumber(signal.signalScore, 0),
    jargonScore: toNumber(signal.jargonScore, 0),
    trendPack,
    is2026Trend,
    accepted,
    skipReason,
    minSignalScore: toNumber(signal.minSignalScore, 0),
    signalsJson,
  };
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
  const respectPolling = options?.respectPolling ?? true;
  const sources = await prisma.source.findMany({
    where: { enabled: true },
    orderBy: [{ priority: "asc" }, { id: "asc" }],
  });
  const now = new Date();
  const window = ingestionWindowUtc(now, env.INGEST_LOOKBACK_DAYS);
  let itemsIngested = 0;
  let errorsCount = 0;
  const sourceSummary: JsonRecord[] = [];
  const sourceIdsForDue = new Set<number>();

  for (const source of sources) {
    const started = Date.now();
    const config = parseJson<Record<string, unknown>>(source.configJson, {});
    const signalConfig = parseSourceSignalConfig(config);
    const dueInfo = sourceIsDue(source.lastFetchedAt, source.pollingMinutes);
    if (respectPolling && !dueInfo.due) {
      const lastFetched = source.lastFetchedAt?.toISOString() ?? "never";
      const nextDue = dueInfo.nextDue?.toISOString() ?? "unknown";
      await logStep({
        runId,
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
    if (!respectPolling && !dueInfo.due) {
      const lastFetched = source.lastFetchedAt?.toISOString() ?? "never";
      const nextDue = dueInfo.nextDue?.toISOString() ?? "unknown";
      await logStep({
        runId,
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

    let result;
    if (source.sourceType === SourceType.rss) {
      result = await fetchRss(config, source.name);
    } else if (source.sourceType === SourceType.scrape) {
      result = await fetchScrape(config, source.name);
    } else if (source.sourceType === SourceType.x) {
      result = await fetchX(config, source.name);
    } else if (source.sourceType === SourceType.grok) {
      result = await fetchGrok(config, source.name);
    } else {
      result = { records: [], warnings: [], errors: [`Unknown source type: ${source.sourceType}`] };
    }

    const unconfigured = detectUnconfiguredConnector(result.warnings);
    if (unconfigured && result.records.length === 0 && result.errors.length === 0) {
      await logStep({
        runId,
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
      // Enforce effective date window (date-only; today inclusive).
      if (!isWithinIngestionWindow(publishedAt, window)) {
        skippedOutOfRange += 1;
        continue;
      }

      const signal = evaluate2026Signal(
        {
          title: record.title,
          summary: record.summary,
          url: record.url,
          payload: record.payload,
        },
        signalConfig,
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

      await prisma.rawItem.create({
        data: {
          sourceId: source.id,
          runId,
          externalId: record.externalId ?? null,
          title: record.title,
          url: record.url,
          normalizedUrl: normalizeUrl(record.url),
          publishedAt,
          author: record.author ?? null,
          summary: record.summary ?? null,
          rawPayload: stringifyJson({
            ...(record.payload ?? {}),
            signal: {
              signalScore: signal.signalScore,
              jargonScore: signal.jargonScore,
              trendPack: signal.trendPack,
              is2026Trend: signal.is2026Trend,
              accepted: signal.accepted,
              skipReason: signal.skipReason,
              minSignalScore: signal.minSignalScore,
              signalsJson: signal.signalsJson,
            },
          }),
        },
      });
      itemsIngested += 1;
      storedRecords += 1;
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

    await prisma.source.update({
      where: { id: source.id },
      data: {
        configJson: stringifyJson({ ...config, ...(result.sourceConfigUpdates ?? {}) }),
      },
    });

    if (result.errors.length === 0) {
      sourceIdsForDue.add(source.id);
    }

    for (const warning of result.warnings) {
      const text = String(warning || "");
      const normalized = text.toLowerCase();
      // Some connector "warnings" are informational (e.g. early-stop optimization).
      const level: "info" | "warning" = normalized.startsWith("early_stop:") ? "info" : "warning";
      await logStep({
        runId,
        level,
        step: "ingestion",
        sourceId: source.id,
        message: `[${source.name}] ${text}`,
      });
    }
    for (const error of result.errors) {
      await logStep({
        runId,
        level: "error",
        step: "ingestion",
        sourceId: source.id,
        message: `[${source.name}] ${error}`,
      });
    }

    await logStep({
      runId,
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

    await delay(Math.round(env.REQUEST_RATE_LIMIT_SECONDS * 1000));
  }

  return { itemsIngested, errorsCount, sources: sourceSummary, sourceIdsForDue: [...sourceIdsForDue] };
}

async function normalizeRawItems(runId: string) {
  const raws = await prisma.rawItem.findMany({ where: { runId }, orderBy: { id: "asc" } });
  let created = 0;
  let accepted = 0;
  let rejected = 0;

  for (const raw of raws) {
    const source = await prisma.source.findUnique({ where: { id: raw.sourceId } });
    const tags = source ? parseJson<string[]>(source.tagsJson, []) : [];
    const signal = readRawSignalSnapshot(raw.rawPayload);
    const isLowSignal = Boolean(signal && !signal.accepted);
    const status = isLowSignal ? ArticleStatus.ignored : ArticleStatus.new;
    const lowSignalFacts =
      isLowSignal && signal
        ? {
            ingestion: {
              accepted: false,
              skip_reason: signal.skipReason,
              signal_score: signal.signalScore,
              min_signal_score: signal.minSignalScore,
              stage: "normalization",
            },
          }
        : null;

    await prisma.article.create({
      data: {
        sourceId: raw.sourceId,
        rawItemId: raw.id,
        title: raw.title,
        url: raw.url,
        normalizedUrl: raw.normalizedUrl,
        canonicalDomain: canonicalDomain(raw.normalizedUrl),
        publishedAt: raw.publishedAt,
        author: raw.author,
        summary: raw.summary,
        language: "en",
        tagsJson: stringifyJson(tags),
        topic: topicFromTags(tags),
        status,
        signalsJson: signal?.signalsJson ? stringifyJson(signal.signalsJson) : null,
        jargonScore: signal ? signal.jargonScore : null,
        trendPack: signal ? signal.trendPack : null,
        is2026Trend: signal ? signal.is2026Trend : false,
        extractedFactsJson: lowSignalFacts ? stringifyJson(lowSignalFacts) : null,
      },
    });
    created += 1;
    if (isLowSignal) {
      rejected += 1;
    } else {
      accepted += 1;
    }
  }

  return { created, accepted, rejected };
}

async function enrichArticles(runId: string) {
  const limit = Math.max(1, Math.min(env.ENRICH_MAX_PER_RUN, 2000));
  const concurrency = Math.max(1, Math.min(env.ENRICH_CONCURRENCY, 12));

  const articles = await prisma.article.findMany({
    where: { rawItem: { runId }, fullText: null, status: { not: ArticleStatus.ignored } },
    orderBy: { id: "asc" },
    take: limit,
  });

  if (!articles.length) {
    return { attempted: 0, enriched: 0, missingAfter: 0 };
  }

  let cursor = 0;
  let enriched = 0;

  const workers = Array.from({ length: Math.min(concurrency, articles.length) }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= articles.length) return;
      await enrichArticle(articles[idx].id);
      enriched += 1;
    }
  });

  await Promise.all(workers);

  const missingAfter = await prisma.article.count({
    where: { rawItem: { runId }, fullText: null, status: { not: ArticleStatus.ignored } },
  });
  return { attempted: articles.length, enriched, missingAfter };
}

function buildCitationCatalogFromArticles(items: Article[]): CitationReference[] {
  return items.map((item, idx) => ({
    citation_id: `A${idx + 1}`,
    article_id: item.id,
    url: item.url,
    title: item.title,
  }));
}

function serializeSelectedNews(items: Article[], citationCatalog: CitationReference[]) {
  const citationByArticleId = new Map<number, string>(
    citationCatalog.map((item) => [item.article_id, item.citation_id]),
  );
  return items.map((item) => ({
    article_id: item.id,
    citation_id: citationByArticleId.get(item.id) ?? null,
    title: item.title,
    url: item.url,
    summary: item.summary || item.fullText || "",
    topic: item.topic,
    language: item.language,
    published_at: item.publishedAt?.toISOString() ?? null,
  }));
}

async function rankAndGeneratePost(args: {
  runId: string;
  forcePost: boolean;
  outputLanguage?: "en" | "tr";
}) {
  const now = new Date();
  const postDate = now.toISOString().slice(0, 10);
  // Pipeline always produces an English draft. Turkish is created later via newsletter refine.
  const language: "en" = "en";

  const existingPost = await prisma.dailyPost.findUnique({ where: { postDate } });
  if (existingPost && !args.forcePost) {
    const existingMetadata = parseJson<Record<string, unknown>>(existingPost.metadataJson, {});
    const existingLanguage = String((existingMetadata as any)?.output_language || "").trim().toLowerCase();
    if (existingLanguage && existingLanguage !== "en") {
      // If prior runs generated a non-English post, regenerate to enforce English-only pipeline draft behavior.
      await prisma.dailyPost.delete({ where: { id: existingPost.id } });
    } else {
    const existingItems = await prisma.dailyPostItem.findMany({ where: { postId: existingPost.id }, orderBy: { position: "asc" } });
    const selected: Article[] = [];
    for (const item of existingItems) {
      const article = await prisma.article.findUnique({ where: { id: item.articleId } });
      if (article) selected.push(article);
    }
    const fallbackCatalog = buildCitationCatalogFromArticles(selected);
    const existingCatalogRaw = Array.isArray(existingMetadata.citation_catalog)
      ? (existingMetadata.citation_catalog as CitationReference[])
      : [];
    const citationCatalog = existingCatalogRaw.length
      ? existingCatalogRaw.map((item, idx) => ({
          citation_id: item.citation_id || `A${idx + 1}`,
          article_id: Number(item.article_id),
          url: item.url,
          title: item.title,
        }))
      : fallbackCatalog;

    await newsletterStore().upsertPipelineDraft({
      runId: args.runId,
      postDate,
      dailyPostId: existingPost.id,
      outputLanguage: language,
      headline: existingPost.headline,
      contentMarkdown: existingPost.contentMarkdown,
      contentText: existingPost.contentText,
      selectedNews: serializeSelectedNews(selected, citationCatalog),
      citationCatalog,
    });

    return { selected, generatedPostId: existingPost.id };
    }
  }

  const windowBounds = ingestionWindowBoundsUtc(now, env.INGEST_LOOKBACK_DAYS);
  const articles = await prisma.article.findMany({
    where: {
      status: { not: ArticleStatus.ignored },
      publishedAt: { gte: windowBounds.startInclusive, lt: windowBounds.endExclusive },
    },
    orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
  });

  const clusters = await prisma.dedupCluster.findMany();
  const clusterPrimary = new Map<number, number | null>(clusters.map((cluster) => [cluster.id, cluster.primaryArticleId]));
  const clusterSizes = new Map<number, number>();

  for (const article of articles) {
    if (!article.clusterId) {
      clusterSizes.set(article.id, 1);
    } else {
      clusterSizes.set(article.clusterId, (clusterSizes.get(article.clusterId) ?? 0) + 1);
    }
  }

  const primaryArticles = articles.filter((article) => {
    if (!article.clusterId) return true;
    return clusterPrimary.get(article.clusterId) === article.id;
  });

  const articleClusterSizes = new Map<number, number>();
  for (const article of primaryArticles) {
    if (!article.clusterId) {
      articleClusterSizes.set(article.id, 1);
    } else {
      articleClusterSizes.set(article.id, clusterSizes.get(article.clusterId) ?? 1);
    }
  }

  let selected = selectTopArticles(
    primaryArticles,
    articleClusterSizes,
    env.DAILY_ITEMS_MIN,
    env.DAILY_ITEMS_MAX,
    env.DAILY_ITEMS,
    { lookbackDays: env.INGEST_LOOKBACK_DAYS, now },
  );

  if (!selected.length) {
    return { selected: [], generatedPostId: undefined };
  }

  if (existingPost && args.forcePost) {
    await prisma.dailyPost.delete({ where: { id: existingPost.id } });
  }

  // Ensure the final post is grounded in enriched content for the selected items.
  // (Some sources provide no summaries; enrichment is what fetches full text + facts.)
  const selectedIds = selected.map((article) => article.id);
  const idsToEnrich = selected.filter((article) => !article.fullText).map((article) => article.id);
  if (idsToEnrich.length) {
    let cursor = 0;
    const concurrency = Math.max(1, Math.min(3, idsToEnrich.length));
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= idsToEnrich.length) return;
        try {
          await enrichArticle(idsToEnrich[idx]);
        } catch {
          // Best-effort: keep going; failures show up as missing fullText + retrieval facts.
        }
      }
    });
    await Promise.all(workers);

    const refreshed = await prisma.article.findMany({ where: { id: { in: selectedIds } } });
    const byId = new Map(refreshed.map((article) => [article.id, article]));
    selected = selectedIds.map((id) => byId.get(id)).filter(Boolean) as Article[];
  }

  for (const article of selected) {
    await prisma.article.update({
      where: { id: article.id },
      data: { relevanceScore: scoreArticle(article, articleClusterSizes.get(article.id) ?? 1) },
    });
  }

  const generated = await generateDailyPost(selected, language);
  const citationCatalog = generated.citationCatalog?.length
    ? generated.citationCatalog
    : buildCitationCatalogFromArticles(selected);

  const dailyPost = await prisma.dailyPost.create({
    data: {
      postDate,
      headline: generated.headline,
      contentMarkdown: generated.markdown,
      contentText: generated.text,
      generatedBy: generated.provider,
      metadataJson: stringifyJson({
        run_id: args.runId,
        selected_article_ids: selected.map((item) => item.id),
        output_language: language,
        citation_catalog: citationCatalog,
        prompt_snapshot: generated.promptSnapshot,
      }),
    },
  });

  for (let idx = 0; idx < selected.length; idx += 1) {
    const article = selected[idx];
    await prisma.article.update({ where: { id: article.id }, data: { status: ArticleStatus.selected } });
    await prisma.dailyPostItem.create({
      data: {
        postId: dailyPost.id,
        articleId: article.id,
        position: idx + 1,
        rationale: `rank=${scoreArticle(article, articleClusterSizes.get(article.id) ?? 1)}`,
      },
    });
  }

  await newsletterStore().upsertPipelineDraft({
    runId: args.runId,
    postDate,
    dailyPostId: dailyPost.id,
    outputLanguage: language,
    headline: dailyPost.headline,
    contentMarkdown: dailyPost.contentMarkdown,
    contentText: dailyPost.contentText,
    selectedNews: serializeSelectedNews(selected, citationCatalog),
    citationCatalog,
  });

  return { selected, generatedPostId: dailyPost.id };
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
  let selected: Article[] = [];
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
    duplicatesCount = await deduplicateRecent(env.INGEST_LOOKBACK_DAYS);
    await logStep({ runId, level: "info", step: "dedup", message: "Dedup completed", durationMs: Date.now() - dedupStart, payload: { duplicatesCount } });

    const rankingStart = Date.now();
    if (env.VERBOSE_LOGS) {
      logger.debug({ runId, stage: "post_generation", forcePost: Boolean(options?.forcePost) }, "pipeline_stage_started");
    }
    const ranked = await rankAndGeneratePost({
      runId,
      forcePost: Boolean(options?.forcePost),
      outputLanguage: options?.outputLanguage,
    });
    selected = ranked.selected;
    generatedPostId = ranked.generatedPostId;
    await logStep({
      runId,
      level: "info",
      step: "post_generation",
      message: "Post generation completed",
      durationMs: Date.now() - rankingStart,
      payload: { selectedCount: selected.length, generatedPostId },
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
      selectedCount: selected.length,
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
    selectedCount: selected.length,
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
