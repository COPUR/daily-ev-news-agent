import crypto from "node:crypto";
import axios from "axios";
import { Router, type Request, type Response } from "express";
import {
  ArticleStatus,
  RunStatus,
  RunTrigger,
  SourceType,
  Topic,
  type Prisma,
} from "@prisma/client";
import { env } from "../config/env.js";
import { prisma } from "../db/client.js";
import { markSourcesFetchedForRun, runPipeline } from "../services/pipeline.js";
import { fetchRss } from "../services/connectors/rss.js";
import { fetchScrape } from "../services/connectors/scrape.js";
import { fetchX } from "../services/connectors/x.js";
import { fetchGrok } from "../services/connectors/grok.js";
import { clusterCandidates } from "../services/dedup.js";
import { enrichArticle } from "../services/enrichment.js";
import { parseJson, stringifyJson } from "../utils/json.js";
import { computeSimhash, localEmbedding } from "../utils/text.js";
import { normalizeUrl } from "../utils/url.js";
import { normalizeXHandle } from "../utils/x.js";
import { findSensitivePaths, redactSensitive } from "../utils/redact.js";
import { newsletterStore } from "../services/newsletterStore.js";
import { generateArticleVariant } from "../services/articleVariants.js";
import { clearSecret, listConfig, listSecrets, setSecret, updateConfig } from "../services/runtimeAdmin.js";
import {
  listSchedulerJobs,
  runSchedulerJobNow,
  schedulerStatus,
  updateSchedulerJob,
  type SchedulerJobId,
} from "../services/scheduler.js";
import { localChatCompletion } from "../services/localLlm.js";
import { runHuggingFacePrompt } from "../services/huggingface.js";
import { evaluate2026Signal, listTrendPacks, parseSourceSignalConfig } from "../services/taxonomy.js";
import { ingestionWindowBoundsUtc } from "../services/newsDatePolicy.js";
import {
  authenticate as authenticateInternalUser,
  authorizeRequest as authorizeInternalRequest,
  logout as logoutInternalUser,
} from "../services/internalAuth.js";
import { createCpoPricingEngineRouter } from "./cpoPricingEngine.js";

function parseArticle(article: any) {
  return {
    ...article,
    tagsJson: parseJson(article.tagsJson, []),
    entitiesJson: parseJson(article.entitiesJson, {}),
    signalsJson: parseJson(article.signalsJson, {}),
    extractedFactsJson: parseJson(article.extractedFactsJson, {}),
  };
}

function parseSource(source: any) {
  const authRaw = String(source.authJson ?? "").trim();
  const authConfigured = Boolean(authRaw && authRaw !== "null" && authRaw !== "{}");
  const config = parseJson(source.configJson, {});
  return {
    ...source,
    sourceType: source.sourceType,
    tagsJson: parseJson(source.tagsJson, []),
    // If user mistakenly pastes secrets into configJson, never echo them back.
    configJson: redactSensitive(config),
    // Never return auth payloads to the dashboard/API. Secrets belong in runtime secrets (.env) panel.
    authJson: null,
    authConfigured,
  };
}

function httpError(error: unknown) {
  const message = String(redactSensitive(String(error instanceof Error ? error.message : error)));
  const statusCode = Number((error as { statusCode?: number } | null | undefined)?.statusCode || 0);
  const code = String((error as { code?: string } | null | undefined)?.code || "").trim() || null;
  if (statusCode >= 400 && statusCode <= 599) {
    return { statusCode, message, code };
  }
  const lower = message.toLowerCase();
  const fallbackStatus = lower.includes("not found") ? 404 : 400;
  return { statusCode: fallbackStatus, message, code };
}

function createApiError(statusCode: number, message: string, code?: string) {
  const error = new Error(message) as Error & { statusCode?: number; code?: string };
  error.statusCode = statusCode;
  if (code) error.code = code;
  return error;
}

function sendError(reply: Response, error: unknown) {
  const e = httpError(error);
  if (e.statusCode === 401) {
    reply.setHeader("WWW-Authenticate", 'Bearer realm="internal-api"');
  }
  if (e.statusCode === 429) {
    const retryAfterMatch = /retry in\s+(\d+)s/i.exec(e.message);
    if (retryAfterMatch?.[1]) {
      reply.setHeader("Retry-After", retryAfterMatch[1]);
    }
  }
  return reply.status(e.statusCode).json({
    detail: e.message,
    ...(e.code ? { code: e.code } : {}),
  });
}

function assertNoSecretsInJson(value: unknown, label: string) {
  const hits = findSensitivePaths(value);
  if (hits.length > 0) {
    const preview = hits.slice(0, 5).join(", ");
    throw new Error(
      `${label} appears to contain secrets (paths: ${preview}${hits.length > 5 ? ", ..." : ""}). ` +
      "Do not store secrets in source config/auth. Use Config & Secrets (.env) instead.",
    );
  }
}

function parseSortDir(value: unknown): Prisma.SortOrder {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "asc" ? "asc" : "desc";
}

function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim();
  return raw && allowed.has(raw) ? raw : fallback;
}

function parseBooleanQuery(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = String(value).trim().toLowerCase();
  if (!raw) return undefined;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return undefined;
}

async function requireSecretAdminAccess(request: Request, reply: Response): Promise<boolean> {
  if (!env.SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH) return true;
  try {
    await authorizeInternalRequest(request);
    return true;
  } catch (error) {
    sendError(reply, error);
    return false;
  }
}

async function loadArticleDetail(articleId: number) {
  const row = await prisma.article.findUnique({
    where: { id: articleId },
    include: {
      source: true,
      rawItem: true,
      relatedLinks: true,
      variants: { orderBy: { updatedAt: "desc" } },
      cluster: true,
    },
  });
  if (!row) return null;

  const parsed = parseArticle(row);
  const { embedding, ...article } = parsed as any;

  return {
    article: {
      ...article,
      embeddingSize: embedding ? Number(embedding.length ?? 0) : 0,
    },
    source: parseSource(row.source),
    rawItem: row.rawItem
      ? {
        ...row.rawItem,
        rawPayload: parseJson(row.rawItem.rawPayload, null),
      }
      : null,
    relatedLinks: row.relatedLinks,
    variants: (row.variants || []).map((variant) => ({
      ...variant,
      requestJson: redactSensitive(parseJson(variant.requestJson, null)),
      responseJson: redactSensitive(parseJson(variant.responseJson, null)),
    })),
    cluster: row.cluster ? { id: row.cluster.id, primaryArticleId: row.cluster.primaryArticleId } : null,
  };
}

type HealthStatus = "ok" | "warn" | "fail" | "skip";

function truncateText(value: unknown, max = 8000) {
  const text = String(value ?? "");
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)) + "…";
}

function buildArticleContext(article: any) {
  const parts: string[] = [];
  if (article?.title) parts.push(`TITLE: ${article.title}`);
  if (article?.url) parts.push(`URL: ${article.url}`);
  if (article?.publishedAt) parts.push(`PUBLISHED: ${new Date(article.publishedAt).toISOString()}`);
  if (article?.topic) parts.push(`TOPIC: ${article.topic}`);
  if (article?.language) parts.push(`LANGUAGE: ${article.language}`);
  if (article?.summary) parts.push(`SUMMARY:\n${truncateText(article.summary, 2000)}`);

  const facts = parseJson(article?.extractedFactsJson, null);
  const entities = parseJson(article?.entitiesJson, null);
  if (facts) parts.push(`EXTRACTED_FACTS_JSON:\n${JSON.stringify(facts, null, 2)}`);
  if (entities) parts.push(`ENTITIES_JSON:\n${JSON.stringify(entities, null, 2)}`);

  if (article?.fullText) parts.push(`FULL_TEXT (truncated):\n${truncateText(article.fullText, 8000)}`);
  return parts.join("\n\n");
}

type LocalPromptProvider = "local" | "huggingface";

function parseLocalPromptProvider(value: unknown): LocalPromptProvider {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "huggingface" ? "huggingface" : "local";
}

function buildSingleTurnPrompt(messages: Array<{ role: "system" | "user" | "assistant"; content: string }>): string {
  return messages
    .map((message) => `${String(message.role || "").toUpperCase()}:\n${String(message.content || "")}`)
    .join("\n\n")
    .trim();
}

function parseSchedulerJobId(value: unknown): SchedulerJobId {
  const id = String(value || "").trim().toLowerCase();
  if (id === "daily_pipeline" || id === "cpo_sources_hourly") return id;
  throw createApiError(400, `Unsupported scheduler job id: ${id || "<empty>"}`, "invalid_scheduler_job");
}

async function timedProbe<T>(fn: () => Promise<T>) {
  const startedAt = Date.now();
  try {
    const data = await fn();
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      data,
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: String(error instanceof Error ? error.message : error),
    };
  }
}

export function createApiRouter() {
  const router = Router();

  router.use("/cpo-pricing-engine", createCpoPricingEngineRouter());

  router.get("/health", (_, reply) => {
    reply.json({ status: "ok", app: "Daily EV News Agent Node (Express)", utcTime: new Date().toISOString() });
  });

  router.get("/health/verbose", async (request, reply) => {
    const startedAt = Date.now();
    const probe = !["0", "false", "no", "off"].includes(String(request.query.probe ?? "true").toLowerCase());
    const timeoutMs = Math.max(1000, Math.min(Number(request.query.timeoutMs ?? 5000), 20000));
    const checks: Array<{
      id: string;
      category: string;
      status: HealthStatus;
      configured?: boolean;
      latencyMs?: number;
      message: string;
      details?: unknown;
    }> = [];

    const addCheck = (entry: {
      id: string;
      category: string;
      status: HealthStatus;
      configured?: boolean;
      latencyMs?: number;
      message: string;
      details?: unknown;
    }) => {
      checks.push(entry);
    };

    const dbHealth = await timedProbe(async () => {
      await prisma.$queryRawUnsafe("SELECT 1");
      const [sources, articles, runs, dbList] = await Promise.all([
        prisma.source.count(),
        prisma.article.count(),
        prisma.pipelineRun.count(),
        prisma.$queryRawUnsafe("PRAGMA database_list;") as any,
      ]);
      const mainFile = Array.isArray(dbList)
        ? (dbList.find((row: any) => String(row?.name || "") === "main")?.file ?? null)
        : null;
      return { sources, articles, runs, databaseFile: mainFile };
    });
    addCheck({
      id: "database.prisma",
      category: "storage",
      status: dbHealth.ok ? "ok" : "fail",
      latencyMs: dbHealth.latencyMs,
      configured: true,
      message: dbHealth.ok ? "Prisma/SQLite reachable" : "Database probe failed",
      details: dbHealth.ok ? dbHealth.data : { error: dbHealth.error },
    });

    const scheduler = schedulerStatus();
    addCheck({
      id: "scheduler.cron",
      category: "runtime",
      status: scheduler.running ? "ok" : "warn",
      configured: true,
      message: scheduler.running ? "Scheduler running" : "Scheduler not running",
      details: scheduler,
    });

    const newsletterHealth = await timedProbe(async () => {
      const [total, latest] = await Promise.all([
        prisma.newsletterDocumentRecord.count(),
        prisma.newsletterDocumentRecord.findFirst({ orderBy: { updatedAt: "desc" } }),
      ]);
      return {
        store: "sqlite",
        totalDocuments: total,
        latestDocumentId: latest?.id ?? null,
        latestUpdatedAt: latest?.updatedAt?.toISOString?.() ?? null,
      };
    });
    addCheck({
      id: "storage.newsletter_store",
      category: "storage",
      status: newsletterHealth.ok ? "ok" : "fail",
      configured: true,
      latencyMs: newsletterHealth.latencyMs,
      message: newsletterHealth.ok ? "Newsletter store reachable (SQLite)" : "Newsletter store unavailable",
      details: newsletterHealth.ok ? newsletterHealth.data : { error: newsletterHealth.error },
    });

    const sourceDistribution = await timedProbe(async () => {
      const sources = await prisma.source.findMany({
        select: { sourceType: true, enabled: true, lastFetchedAt: true, pollingMinutes: true, name: true },
        orderBy: [{ priority: "asc" }, { id: "asc" }],
      });
      const byType: Record<string, { total: number; enabled: number }> = {};
      for (const source of sources) {
        const key = source.sourceType;
        if (!byType[key]) {
          byType[key] = { total: 0, enabled: 0 };
        }
        byType[key].total += 1;
        if (source.enabled) byType[key].enabled += 1;
      }
      return { total: sources.length, byType };
    });
    addCheck({
      id: "connectors.sources",
      category: "connectors",
      status: sourceDistribution.ok ? "ok" : "warn",
      configured: true,
      latencyMs: sourceDistribution.latencyMs,
      message: sourceDistribution.ok ? "Source connectors loaded from DB" : "Source connector overview unavailable",
      details: sourceDistribution.ok ? sourceDistribution.data : { error: sourceDistribution.error },
    });

    const latestRun = await timedProbe(async () => prisma.pipelineRun.findFirst({ orderBy: { startedAt: "desc" } }));
    addCheck({
      id: "pipeline.latest_run",
      category: "pipeline",
      status: latestRun.ok ? "ok" : "warn",
      configured: true,
      latencyMs: latestRun.latencyMs,
      message: latestRun.ok ? "Latest pipeline run resolved" : "Could not load latest pipeline run",
      details: latestRun.ok
        ? {
          runId: latestRun.data?.id ?? null,
          status: latestRun.data?.status ?? null,
          startedAt: latestRun.data?.startedAt ?? null,
          finishedAt: latestRun.data?.finishedAt ?? null,
        }
        : { error: latestRun.error },
    });

    const scraperSanity = await timedProbe(async () => {
      const scrapeSources = await prisma.source.findMany({
        where: { enabled: true, sourceType: SourceType.scrape },
        select: { id: true, name: true },
        orderBy: [{ priority: "asc" }, { id: "asc" }],
      });
      if (!scrapeSources.length) {
        return {
          enabledScrapeSources: 0,
          successfulSources: 0,
          blockedSources: [] as string[],
          errorSources: [] as string[],
          sampleIssues: [] as Array<{ sourceId: number; sourceName: string; ts: string; level: string; message: string }>,
        };
      }

      const sourceIds = scrapeSources.map((source) => source.id);
      const sourceNameById = new Map(scrapeSources.map((source) => [source.id, source.name]));
      const logs = await prisma.pipelineLog.findMany({
        where: {
          step: "ingestion",
          sourceId: { in: sourceIds },
        },
        orderBy: { ts: "desc" },
        take: 800,
      });

      const successfulSourceIds = new Set<number>();
      const blockedSourceIds = new Set<number>();
      const errorSourceIds = new Set<number>();
      const sampleIssues: Array<{ sourceId: number; sourceName: string; ts: string; level: string; message: string }> = [];

      for (const row of logs) {
        const sourceId = Number(row.sourceId || 0);
        if (!sourceId) continue;
        const message = String(row.message || "");
        const lowered = message.toLowerCase();

        if (row.level === "info" && message.startsWith("Source ingested")) {
          successfulSourceIds.add(sourceId);
        }

        const blocked = lowered.includes("source_blocked:");
        const hardError = row.level === "error" || lowered.includes("could not fetch list page");
        if (blocked) blockedSourceIds.add(sourceId);
        if (hardError) errorSourceIds.add(sourceId);

        if ((blocked || hardError) && sampleIssues.length < 12) {
          sampleIssues.push({
            sourceId,
            sourceName: String(sourceNameById.get(sourceId) || `source-${sourceId}`),
            ts: row.ts.toISOString(),
            level: row.level,
            message,
          });
        }
      }

      const toNames = (ids: Set<number>) =>
        [...ids].map((id) => String(sourceNameById.get(id) || `source-${id}`)).sort((a, b) => a.localeCompare(b));

      return {
        enabledScrapeSources: scrapeSources.length,
        successfulSources: successfulSourceIds.size,
        blockedSources: toNames(blockedSourceIds),
        errorSources: toNames(errorSourceIds),
        sampleIssues,
      };
    });
    if (!scraperSanity.ok) {
      addCheck({
        id: "sanity.scraper",
        category: "sanity",
        status: "warn",
        configured: true,
        latencyMs: scraperSanity.latencyMs,
        message: "Scraper sanity check unavailable",
        details: { error: scraperSanity.error },
      });
    } else {
      const data = scraperSanity.data!;
      const blockedCount = data.blockedSources.length;
      const errorCount = data.errorSources.length;
      const hasIssues = blockedCount > 0 || errorCount > 0;
      const hasSuccess = data.successfulSources > 0;
      const status: HealthStatus =
        data.enabledScrapeSources === 0
          ? "skip"
          : !hasSuccess && hasIssues
            ? "fail"
            : hasIssues
              ? "warn"
              : "ok";
      const message =
        data.enabledScrapeSources === 0
          ? "No enabled scrape sources configured"
          : !hasSuccess && hasIssues
            ? "Scraper sanity failed: no recent successful scrape ingestion and blocking/errors detected"
            : hasIssues
              ? "Scraper sanity warning: some scrape sources are blocked or erroring"
              : "Scraper sanity passed: scrape sources ingested recently";

      addCheck({
        id: "sanity.scraper",
        category: "sanity",
        status,
        configured: data.enabledScrapeSources > 0,
        latencyMs: scraperSanity.latencyMs,
        message,
        details: data,
      });
    }

    const converterSanity = await timedProbe(async () => {
      const doc = await newsletterStore().latestDocument();
      if (!doc) {
        return {
          hasDocument: false,
          documentId: null as string | null,
          collectionId: null as string | null,
          pipelineRunId: null as string | null,
          enVariantStatus: null as string | null,
          trVariantStatus: null as string | null,
          trTrace: null as {
            valid: boolean;
            linkedRatio: number;
            missingCitations: string[];
            orphanCitations: string[];
          } | null,
          warningCount: 0,
          errorCount: 0,
          recentTurkishLogs: [] as Array<{ ts: string; level: string; message: string; payload: unknown }>,
        };
      }

      const collection = (doc.newsletter?.news_collections || [])[0];
      const variants = Array.isArray(collection?.language_variants) ? collection.language_variants : [];
      const enVariant = variants.find((variant: any) => String(variant?.language || "").toLowerCase() === "en") as any;
      const trVariant = variants.find((variant: any) => String(variant?.language || "").toLowerCase() === "tr") as any;
      const validation = trVariant?.citation_validation || null;

      const pipelineRunId = String((doc as any).pipeline_run_id || "").trim() || null;
      const turkishLogs = pipelineRunId
        ? await prisma.pipelineLog.findMany({
            where: { runId: pipelineRunId, step: "turkish_news" },
            orderBy: { ts: "desc" },
            take: 40,
          })
        : [];
      const warningCount = turkishLogs.filter((entry) => entry.level === "warning").length;
      const errorCount = turkishLogs.filter((entry) => entry.level === "error").length;

      const trTrace = validation
        ? {
            valid: Boolean(validation.valid),
            linkedRatio: Number(validation.linked_ratio ?? 0),
            missingCitations: Array.isArray(validation.missing_citations)
              ? validation.missing_citations.map((item: unknown) => String(item))
              : [],
            orphanCitations: Array.isArray(validation.orphan_citations)
              ? validation.orphan_citations.map((item: unknown) => String(item))
              : [],
          }
        : null;

      return {
        hasDocument: true,
        documentId: String(doc.id || ""),
        collectionId: String(collection?.collection_id || "") || null,
        pipelineRunId,
        enVariantStatus: enVariant ? String(enVariant.post_status || "draft") : null,
        trVariantStatus: trVariant ? String(trVariant.post_status || "draft") : null,
        trTrace,
        warningCount,
        errorCount,
        recentTurkishLogs: turkishLogs.slice(0, 10).map((entry) => ({
          ts: entry.ts.toISOString(),
          level: entry.level,
          message: entry.message,
          payload: parseJson(entry.payloadJson, null),
        })),
      };
    });
    if (!converterSanity.ok) {
      addCheck({
        id: "sanity.news_converter",
        category: "sanity",
        status: "warn",
        configured: true,
        latencyMs: converterSanity.latencyMs,
        message: "News converter sanity check unavailable",
        details: { error: converterSanity.error },
      });
    } else {
      const data = converterSanity.data!;
      const hasDocument = data.hasDocument;
      const hasEnVariant = Boolean(data.enVariantStatus);
      const hasTrVariant = Boolean(data.trVariantStatus);
      const traceInvalid = data.trTrace ? data.trTrace.valid === false : false;
      const hasIssues = data.errorCount > 0 || data.warningCount > 0;
      const status: HealthStatus =
        !hasDocument
          ? "warn"
          : !hasEnVariant
            ? "fail"
            : traceInvalid
              ? "fail"
              : !hasTrVariant
                ? "warn"
                : hasIssues
                  ? "warn"
                  : "ok";
      const message =
        !hasDocument
          ? "No newsletter document found yet; run pipeline before converter sanity"
          : !hasEnVariant
            ? "News converter sanity failed: English draft variant missing"
            : traceInvalid
              ? "News converter sanity failed: Turkish citation trace validation failed"
              : !hasTrVariant
                ? "News converter sanity warning: Turkish variant not created yet"
                : hasIssues
                  ? "News converter sanity warning: recent Turkish conversion warnings/errors found"
                  : "News converter sanity passed: Turkish variant trace validation clean";

      addCheck({
        id: "sanity.news_converter",
        category: "sanity",
        status,
        configured: hasDocument,
        latencyMs: converterSanity.latencyMs,
        message,
        details: data,
      });
    }

    const openAiConfigured = Boolean(env.OPENAI_API_KEY);
    const openAiActive = env.LLM_PROVIDER === "openai";
    if (openAiConfigured && probe) {
      const openAiProbe = await timedProbe(async () => {
        const response = await axios.get("https://api.openai.com/v1/models", {
          timeout: timeoutMs,
          headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
        });
        return { reachable: true, modelsCount: Array.isArray(response.data?.data) ? response.data.data.length : null };
      });
      addCheck({
        id: "llm.openai",
        category: "llm",
        status: openAiProbe.ok ? "ok" : env.LLM_PROVIDER === "openai" ? "fail" : "warn",
        configured: true,
        latencyMs: openAiProbe.latencyMs,
        message: openAiProbe.ok ? "OpenAI API reachable" : "OpenAI probe failed",
        details: openAiProbe.ok ? openAiProbe.data : { error: openAiProbe.error },
      });
    } else {
      addCheck({
        id: "llm.openai",
        category: "llm",
        status: openAiConfigured ? "skip" : openAiActive ? "fail" : "skip",
        configured: openAiConfigured,
        message: openAiConfigured
          ? "OpenAI configured; probe skipped"
          : openAiActive
            ? "OpenAI API key missing for active provider"
            : "OpenAI not configured (inactive provider)",
      });
    }

    const xaiConfigured = Boolean(env.XAI_API_KEY);
    const xaiActive = env.LLM_PROVIDER === "xai";
    if (xaiConfigured && probe) {
      const xaiProbe = await timedProbe(async () => {
        const response = await axios.get(`${env.XAI_BASE_URL.replace(/\/$/, "")}/models`, {
          timeout: timeoutMs,
          headers: { Authorization: `Bearer ${env.XAI_API_KEY}` },
        });
        return { reachable: true, modelsCount: Array.isArray(response.data?.data) ? response.data.data.length : null };
      });
      addCheck({
        id: "llm.xai",
        category: "llm",
        status: xaiProbe.ok ? "ok" : env.LLM_PROVIDER === "xai" ? "fail" : "warn",
        configured: true,
        latencyMs: xaiProbe.latencyMs,
        message: xaiProbe.ok ? "xAI API reachable" : "xAI probe failed",
        details: xaiProbe.ok ? xaiProbe.data : { baseUrl: env.XAI_BASE_URL, error: xaiProbe.error },
      });
    } else {
      addCheck({
        id: "llm.xai",
        category: "llm",
        status: xaiConfigured ? "skip" : xaiActive ? "fail" : "skip",
        configured: xaiConfigured,
        message: xaiConfigured
          ? "xAI configured; probe skipped"
          : xaiActive
            ? "XAI_API_KEY missing for active provider"
            : "xAI not configured (inactive provider)",
      });
    }

    const hfConfigured = Boolean(env.HUGGINGFACE_API_KEY);
    const hfActive = env.LLM_PROVIDER === "huggingface";
    if (hfConfigured && probe) {
      const hfProbe = await timedProbe(async () => {
        const [whoami, modelInfo] = await Promise.all([
          axios.get("https://huggingface.co/api/whoami-v2", {
            timeout: timeoutMs,
            headers: { Authorization: `Bearer ${env.HUGGINGFACE_API_KEY}` },
          }),
          axios.get(`https://huggingface.co/api/models/${env.HUGGINGFACE_MODEL_ID}?expand=inferenceProviderMapping`, {
            timeout: timeoutMs,
          }),
        ]);
        const mapping = modelInfo.data?.inferenceProviderMapping || {};
        return {
          whoami: whoami.data?.name ?? null,
          modelId: env.HUGGINGFACE_MODEL_ID,
          endpointConfigured: Boolean(env.HUGGINGFACE_ENDPOINT_URL),
          providers: Object.keys(mapping),
        };
      });
      addCheck({
        id: "llm.huggingface",
        category: "llm",
        status: hfProbe.ok ? "ok" : env.LLM_PROVIDER === "huggingface" ? "fail" : "warn",
        configured: true,
        latencyMs: hfProbe.latencyMs,
        message: hfProbe.ok ? "Hugging Face reachable and token valid" : "Hugging Face probe failed",
        details: hfProbe.ok ? hfProbe.data : { modelId: env.HUGGINGFACE_MODEL_ID, error: hfProbe.error },
      });
    } else {
      addCheck({
        id: "llm.huggingface",
        category: "llm",
        status: hfConfigured ? "skip" : hfActive ? "fail" : "skip",
        configured: hfConfigured,
        message: hfConfigured
          ? "Hugging Face configured; probe skipped"
          : hfActive
            ? "HUGGINGFACE_API_KEY missing for active provider"
            : "Hugging Face not configured (inactive provider)",
        details: {
          modelId: env.HUGGINGFACE_MODEL_ID,
          endpointConfigured: Boolean(env.HUGGINGFACE_ENDPOINT_URL),
        },
      });
    }

    const hfToOpenAiFallbackEnabled = env.LLM_PROVIDER === "huggingface" && Boolean(env.OPENAI_API_KEY);
    addCheck({
      id: "llm.fallback.hf_to_openai",
      category: "llm",
      status: hfToOpenAiFallbackEnabled ? "ok" : env.LLM_PROVIDER === "huggingface" ? "warn" : "skip",
      configured: hfToOpenAiFallbackEnabled,
      message: hfToOpenAiFallbackEnabled
        ? "HF -> OpenAI fallback enabled for Turkish refinement"
        : env.LLM_PROVIDER === "huggingface"
          ? "HF -> OpenAI fallback disabled (OPENAI_API_KEY missing)"
          : "HF -> OpenAI fallback not applicable (LLM_PROVIDER is not 'huggingface')",
      details: { llmProvider: env.LLM_PROVIDER },
    });

    const localConfigured = Boolean(String(env.LOCAL_LLM_BASE_URL || "").trim());
    if (localConfigured && probe) {
      const localProbe = await timedProbe(async () => {
        const base = String(env.LOCAL_LLM_BASE_URL || "").trim().replace(/\/+$/, "");
        const headers = env.LOCAL_LLM_API_KEY ? { Authorization: `Bearer ${env.LOCAL_LLM_API_KEY}` } : undefined;
        const openAiModelsUrl = base.includes("/v1/")
          ? base.endsWith("/v1")
            ? `${base}/models`
            : base.endsWith("/models")
              ? base
              : `${base}/models`
          : `${base}/v1/models`;

        try {
          const response = await axios.get(openAiModelsUrl, { timeout: timeoutMs, headers });
          const models = response.data?.data;
          return {
            reachable: true,
            protocol: "openai_compatible",
            baseUrl: env.LOCAL_LLM_BASE_URL,
            modelHint: env.LOCAL_LLM_MODEL,
            modelsCount: Array.isArray(models) ? models.length : null,
          };
        } catch (openAiError) {
          const ollamaTagsUrl = base.includes("/api/") ? `${base.replace(/\/api\/.*$/, "/api")}/tags` : `${base}/api/tags`;
          try {
            const response = await axios.get(ollamaTagsUrl, { timeout: timeoutMs, headers });
            const models = response.data?.models;
            return {
              reachable: true,
              protocol: "ollama",
              baseUrl: env.LOCAL_LLM_BASE_URL,
              modelHint: env.LOCAL_LLM_MODEL,
              modelsCount: Array.isArray(models) ? models.length : null,
            };
          } catch (ollamaError) {
            const openAiMessage = String(openAiError instanceof Error ? openAiError.message : openAiError);
            const ollamaMessage = String(ollamaError instanceof Error ? ollamaError.message : ollamaError);
            throw new Error(`openai_probe_failed:${openAiMessage}; ollama_probe_failed:${ollamaMessage}`);
          }
        }
      });
      addCheck({
        id: "llm.local",
        category: "llm",
        status: localProbe.ok ? "ok" : "warn",
        configured: true,
        latencyMs: localProbe.latencyMs,
        message: localProbe.ok ? "Local LLM endpoint reachable" : "Local LLM probe failed",
        details: localProbe.ok ? localProbe.data : { baseUrl: env.LOCAL_LLM_BASE_URL, error: localProbe.error },
      });
    } else {
      addCheck({
        id: "llm.local",
        category: "llm",
        status: localConfigured ? "skip" : "warn",
        configured: localConfigured,
        message: localConfigured ? "Local LLM configured; probe skipped" : "LOCAL_LLM_BASE_URL not configured",
        details: { baseUrl: env.LOCAL_LLM_BASE_URL, modelHint: env.LOCAL_LLM_MODEL },
      });
    }

    const ollamaConfigured = Boolean(env.OLLAMA_BASE_URL);
    if (ollamaConfigured && probe) {
      const ollamaProbe = await timedProbe(async () => {
        const response = await axios.get(`${env.OLLAMA_BASE_URL.replace(/\/$/, "")}/api/tags`, { timeout: timeoutMs });
        return {
          reachable: true,
          modelsCount: Array.isArray(response.data?.models) ? response.data.models.length : null,
        };
      });
      addCheck({
        id: "llm.ollama",
        category: "llm",
        status: ollamaProbe.ok ? "ok" : env.LLM_PROVIDER === "ollama" ? "fail" : "warn",
        configured: true,
        latencyMs: ollamaProbe.latencyMs,
        message: ollamaProbe.ok ? "Ollama reachable" : "Ollama probe failed",
        details: ollamaProbe.ok ? ollamaProbe.data : { baseUrl: env.OLLAMA_BASE_URL, error: ollamaProbe.error },
      });
    } else {
      addCheck({
        id: "llm.ollama",
        category: "llm",
        status: env.LLM_PROVIDER === "ollama" ? "fail" : "skip",
        configured: false,
        message:
          env.LLM_PROVIDER === "ollama"
            ? "OLLAMA_BASE_URL missing for active provider"
            : "Ollama not configured (inactive provider)",
      });
    }

    const xReadConfigured = Boolean(env.TWITTER_BEARER_TOKEN);
    if (xReadConfigured && probe) {
      const probeHandle = (env.TWITTER_POST_HANDLE || "").replace(/^@/, "").trim() || "XDevelopers";
      const xReadProbe = await timedProbe(async () => {
        const response = await axios.get(`https://api.x.com/2/users/by/username/${probeHandle}`, {
          timeout: timeoutMs,
          headers: { Authorization: `Bearer ${env.TWITTER_BEARER_TOKEN}` },
        });
        return {
          reachable: true,
          userId: response.data?.data?.id ?? null,
          username: response.data?.data?.username ?? probeHandle,
        };
      });
      addCheck({
        id: "integration.x.read",
        category: "integration",
        status: xReadProbe.ok ? "ok" : "warn",
        configured: true,
        latencyMs: xReadProbe.latencyMs,
        message: xReadProbe.ok ? "X read API reachable" : "X read probe failed",
        details: xReadProbe.ok ? xReadProbe.data : { error: xReadProbe.error },
      });
    } else {
      addCheck({
        id: "integration.x.read",
        category: "integration",
        status: xReadConfigured ? "skip" : "warn",
        configured: xReadConfigured,
        message: xReadConfigured ? "X read configured; probe skipped" : "TWITTER_BEARER_TOKEN not configured",
      });
    }

    const xPostConfigured = Boolean(
      env.TWITTER_API_KEY
      && env.TWITTER_API_SECRET
      && env.TWITTER_ACCESS_TOKEN
      && env.TWITTER_ACCESS_TOKEN_SECRET
    );
    addCheck({
      id: "integration.x.post",
      category: "integration",
      status: xPostConfigured ? "ok" : "warn",
      configured: xPostConfigured,
      message: xPostConfigured
        ? "X posting credentials configured"
        : "X posting credentials missing (API key/secret, access token/secret)",
      details: { postHandle: env.TWITTER_POST_HANDLE || null },
    });

    const serperConfigured = Boolean(env.SERPER_API_KEY);
    addCheck({
      id: "integration.serper",
      category: "integration",
      status: serperConfigured ? "skip" : "warn",
      configured: serperConfigured,
      message: serperConfigured
        ? "Serper key configured; live probe intentionally skipped to avoid billable query"
        : "SERPER_API_KEY not configured",
      details: { endpoint: env.SERPER_ENDPOINT },
    });

    const providerStatus =
      checks.some((item) => item.status === "fail")
        ? "fail"
        : checks.some((item) => item.status === "warn")
          ? "warn"
          : "ok";

    reply.json({
      status: providerStatus,
      app: "Daily EV News Agent Node (Express)",
      utcTime: new Date().toISOString(),
      probeEnabled: probe,
      timeoutMs,
      activeLlmProvider: env.LLM_PROVIDER,
      durationMs: Date.now() - startedAt,
      summary: {
        total: checks.length,
        ok: checks.filter((item) => item.status === "ok").length,
        warn: checks.filter((item) => item.status === "warn").length,
        fail: checks.filter((item) => item.status === "fail").length,
        skip: checks.filter((item) => item.status === "skip").length,
      },
      checks,
    });
  });

  router.post("/authenticate", async (request, reply) => {
    try {
      const username = String(request.body?.username ?? "");
      const password = String(request.body?.password ?? "");
      reply.json(await authenticateInternalUser(username, password, request));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/logout", async (request, reply) => {
    try {
      const context = await logoutInternalUser(request);
      reply.json({ status: "ok", ...context });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/business", async (request, reply) => {
    try {
      const context = await authorizeInternalRequest(request);
      reply.json({
        status: "ok",
        message: "secured business endpoint reached",
        token: context,
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/scheduler/jobs", (_request, reply) => {
    const status = schedulerStatus();
    const items = listSchedulerJobs();
    reply.json({
      startedAt: status.startedAt,
      timezone: status.timezone,
      total: items.length,
      items,
    });
  });

  router.put("/scheduler/jobs/:jobId", async (request, reply) => {
    try {
      const jobId = parseSchedulerJobId(request.params.jobId);
      const expressionRaw = (request.body as any)?.expression;
      const enabledRaw = (request.body as any)?.enabled;
      const patch: { expression?: string; enabled?: boolean } = {};
      if (expressionRaw !== undefined) patch.expression = String(expressionRaw || "").trim();
      if (enabledRaw !== undefined) {
        const enabled = parseBooleanQuery(enabledRaw);
        if (enabled === undefined) {
          throw createApiError(400, "enabled must be a boolean-like value", "invalid_scheduler_enabled");
        }
        patch.enabled = enabled;
      }
      if (patch.expression === undefined && patch.enabled === undefined) {
        throw createApiError(
          400,
          "At least one of expression or enabled must be provided.",
          "scheduler_patch_required",
        );
      }
      const item = updateSchedulerJob(jobId, patch);
      reply.json(item);
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/scheduler/jobs/:jobId/run", async (request, reply) => {
    try {
      const jobId = parseSchedulerJobId(request.params.jobId);
      const result = await runSchedulerJobNow(jobId);
      reply.json(result);
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/system/config", async (request, reply) => {
    if (!(await requireSecretAdminAccess(request, reply))) return;
    reply.json(listConfig());
  });

  router.put("/system/config/:key", async (request, reply) => {
    if (!(await requireSecretAdminAccess(request, reply))) return;
    try {
      reply.json(updateConfig(request.params.key, String(request.body?.value ?? "")));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/system/secrets", async (request, reply) => {
    if (!(await requireSecretAdminAccess(request, reply))) return;
    reply.json(await listSecrets());
  });

  router.put("/system/secrets/:key", async (request, reply) => {
    if (!(await requireSecretAdminAccess(request, reply))) return;
    try {
      reply.json(await setSecret(request.params.key, String(request.body?.value ?? "")));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.delete("/system/secrets/:key", async (request, reply) => {
    if (!(await requireSecretAdminAccess(request, reply))) return;
    try {
      reply.json(await clearSecret(request.params.key));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/sources", async (request, reply) => {
    const sourceType = request.query.sourceType ? String(request.query.sourceType) : "";

    const where: Prisma.SourceWhereInput = {};
    if (sourceType) {
      where.sourceType = sourceType as SourceType;
    }

    const rows = await prisma.source.findMany({ where, orderBy: [{ priority: "asc" }, { id: "asc" }] });
    reply.json(rows.map(parseSource));
  });

  router.get("/sources/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 500));
    const offset = Math.max(0, Number(request.query.offset ?? 0));

    const sourceType = request.query.sourceType ? String(request.query.sourceType).trim() : "";

    const where: Prisma.SourceWhereInput = {};
    if (sourceType) {
      where.sourceType = sourceType as SourceType;
    }

    const sortBy = parseSortBy(
      request.query.sortBy,
      new Set(["priority", "id", "name", "sourceType", "enabled", "pollingMinutes", "lastFetchedAt"]),
      "priority",
    );
    const sortDir = parseSortDir(request.query.sortDir);

    const orderBy: Prisma.SourceOrderByWithRelationInput[] = [];
    if (sortBy === "priority") {
      orderBy.push({ priority: sortDir }, { id: "asc" });
    } else if (sortBy === "lastFetchedAt") {
      orderBy.push({ lastFetchedAt: sortDir }, { id: "asc" });
    } else if (sortBy === "name") {
      orderBy.push({ name: sortDir }, { id: "asc" });
    } else if (sortBy === "sourceType") {
      orderBy.push({ sourceType: sortDir }, { id: "asc" });
    } else if (sortBy === "enabled") {
      orderBy.push({ enabled: sortDir }, { id: "asc" });
    } else if (sortBy === "pollingMinutes") {
      orderBy.push({ pollingMinutes: sortDir }, { id: "asc" });
    } else {
      orderBy.push({ id: sortDir });
    }

    const [rows, total] = await Promise.all([
      prisma.source.findMany({ where, orderBy, take: limit, skip: offset }),
      prisma.source.count({ where }),
    ]);

    reply.json({
      items: rows.map(parseSource),
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
    });
  });

  router.get("/sources/health", async (request, reply) => {
    const window = Math.max(5, Math.min(Number(request.query.window ?? 50), 500));
    const sourceIdsRaw = request.query.sourceIds ? String(request.query.sourceIds).trim() : "";
    const sourceIds = sourceIdsRaw
      ? sourceIdsRaw
        .split(",")
        .map((item) => Number(item.trim()))
        .filter((id) => Number.isFinite(id) && id > 0)
      : [];

    const where: Prisma.SourceWhereInput = {};
    if (sourceIds.length) {
      where.id = { in: sourceIds };
    }

    const sources = await prisma.source.findMany({ where, orderBy: [{ priority: "asc" }, { id: "asc" }] });

    const output = [];
    for (const source of sources) {
      const logs = await prisma.pipelineLog.findMany({
        where: { sourceId: source.id, step: "ingestion" },
        orderBy: { ts: "desc" },
        take: window,
      });

      const successCount = logs.filter((item) => item.level === "info" && item.message.startsWith("Source ingested")).length;
      const skippedCount = logs.filter((item) => item.level === "info" && item.message.startsWith("Source skipped")).length;
      const warningCount = logs.filter((item) => item.level === "warning").length;
      const errors = logs.filter((item) => item.level === "error");
      const errorCount = errors.length;
      const signalAcceptedCount = logs.reduce((acc, item) => {
        const payload = parseJson<Record<string, unknown>>(item.payloadJson, {});
        return acc + Number(payload.signalAcceptedCount ?? 0);
      }, 0);
      const signalRejectedCount = logs.reduce((acc, item) => {
        const payload = parseJson<Record<string, unknown>>(item.payloadJson, {});
        return acc + Number(payload.signalRejectedCount ?? 0);
      }, 0);

      output.push({
        sourceId: source.id,
        sourceName: source.name,
        enabled: source.enabled,
        lastFetchedAt: source.lastFetchedAt,
        pollingMinutes: source.pollingMinutes,
        successCount,
        skippedCount,
        warningCount,
        errorCount,
        signalAcceptedCount,
        signalRejectedCount,
        successRate: successCount + errorCount > 0 ? Number((successCount / (successCount + errorCount)).toFixed(4)) : null,
        lastError: errors[0]?.message ?? null,
      });
    }

    reply.json(output);
  });

  router.get("/taxonomy/packs", (_request, reply) => {
    reply.json({ groups: listTrendPacks() });
  });

  router.post("/sources/test-scrape", async (request, reply) => {
    try {
      const body = (request.body || {}) as Record<string, unknown>;
      const sourceId = Number(body.sourceId ?? 0);
      const existing = Number.isFinite(sourceId) && sourceId > 0
        ? await prisma.source.findUnique({ where: { id: sourceId } })
        : null;

      const allowedSourceTypes = new Set(Object.values(SourceType));
      const sourceTypeRaw = String(body.sourceType ?? existing?.sourceType ?? SourceType.scrape).trim();
      if (!allowedSourceTypes.has(sourceTypeRaw as SourceType)) {
        return reply.status(400).json({ detail: `Unsupported sourceType: ${sourceTypeRaw}` });
      }
      const sourceType = sourceTypeRaw as SourceType;

      const sourceName = String(body.name ?? existing?.name ?? "Source Preview").trim() || "Source Preview";
      const baseConfig = existing ? parseJson<Record<string, unknown>>(existing.configJson, {}) : {};
      const patchConfig =
        body.configJson && typeof body.configJson === "object" && !Array.isArray(body.configJson)
          ? (body.configJson as Record<string, unknown>)
          : {};
      const config = { ...baseConfig, ...patchConfig };
      if (config) assertNoSecretsInJson(config, "configJson");

      const previewLimit = Math.max(1, Math.min(Number(body.limit ?? 25), 100));

      let connectorResult;
      if (sourceType === SourceType.rss) {
        connectorResult = await fetchRss(config, sourceName);
      } else if (sourceType === SourceType.scrape) {
        connectorResult = await fetchScrape(config, sourceName);
      } else if (sourceType === SourceType.x) {
        connectorResult = await fetchX(config, sourceName);
      } else if (sourceType === SourceType.grok) {
        connectorResult = await fetchGrok(config, sourceName);
      } else {
        connectorResult = { records: [], warnings: [], errors: [`Unsupported sourceType: ${sourceType}`] };
      }

      const signalConfig = parseSourceSignalConfig(config);
      const enrichedItems = connectorResult.records.map((record) => {
        const signal = evaluate2026Signal(
          {
            title: record.title,
            summary: record.summary,
            url: record.url,
            payload: record.payload,
          },
          signalConfig,
        );
        return {
          externalId: record.externalId ?? null,
          title: record.title,
          url: record.url,
          publishedAt: record.publishedAt ?? null,
          summary: record.summary ?? null,
          signalScore: signal.signalScore,
          jargonScore: signal.jargonScore,
          trendPack: signal.trendPack,
          is2026Trend: signal.is2026Trend,
          accepted: signal.accepted,
          skipReason: signal.skipReason,
          signalsJson: signal.signalsJson,
        };
      });

      const acceptedCount = enrichedItems.filter((item) => item.accepted).length;
      const rejectedCount = enrichedItems.length - acceptedCount;

      reply.json({
        sourceId: existing?.id ?? null,
        sourceName,
        sourceType,
        fetchedCount: connectorResult.records.length,
        previewCount: Math.min(previewLimit, enrichedItems.length),
        acceptedCount,
        rejectedCount,
        signalConfig,
        warnings: connectorResult.warnings,
        errors: connectorResult.errors,
        items: enrichedItems.slice(0, previewLimit),
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/sources", async (request, reply) => {
    try {
      const payload = request.body as any;
      const existing = await prisma.source.findUnique({ where: { name: payload.name } });
      if (existing) {
        return reply.status(409).json({ detail: "Source name already exists" });
      }

      const priority = Number.isFinite(Number(payload.priority)) ? Number(payload.priority) : 100;
      if (payload.configJson) assertNoSecretsInJson(payload.configJson, "configJson");
      if (payload.authJson) assertNoSecretsInJson(payload.authJson, "authJson");

      const created = await prisma.source.create({
        data: {
          sourceType: payload.sourceType as SourceType,
          name: payload.name,
          enabled: Boolean(payload.enabled ?? true),
          priority,
          pollingMinutes: Number(payload.pollingMinutes ?? 1440),
          tagsJson: stringifyJson(payload.tagsJson ?? []),
          configJson: stringifyJson(payload.configJson ?? {}),
          authJson: payload.authJson ? stringifyJson(payload.authJson) : null,
        },
      });
      reply.json(parseSource(created));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.put("/sources/:sourceId", async (request, reply) => {
    try {
      const sourceId = Number(request.params.sourceId);
      const source = await prisma.source.findUnique({ where: { id: sourceId } });
      if (!source) {
        return reply.status(404).json({ detail: "Source not found" });
      }

      const payload = request.body as any;
      if (payload.configJson) assertNoSecretsInJson(payload.configJson, "configJson");
      if (payload.authJson) assertNoSecretsInJson(payload.authJson, "authJson");
      const priority =
        payload.priority !== undefined
          ? Number.isFinite(Number(payload.priority))
            ? Number(payload.priority)
            : source.priority
          : source.priority;
      const updated = await prisma.source.update({
        where: { id: sourceId },
        data: {
          sourceType: payload.sourceType ?? source.sourceType,
          name: payload.name ?? source.name,
          enabled: payload.enabled ?? source.enabled,
          priority,
          pollingMinutes: payload.pollingMinutes ?? source.pollingMinutes,
          tagsJson: payload.tagsJson ? stringifyJson(payload.tagsJson) : source.tagsJson,
          configJson: payload.configJson ? stringifyJson(payload.configJson) : source.configJson,
          authJson: payload.authJson !== undefined ? stringifyJson(payload.authJson) : source.authJson,
        },
      });
      reply.json(parseSource(updated));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/x/preview", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 10), 100));
    const perUser = Math.max(1, Math.min(Number(request.query.perUser ?? 10), 100));

    const sources = await prisma.source.findMany({
      where: { enabled: true, sourceType: SourceType.x },
      orderBy: [{ priority: "asc" }, { id: "asc" }],
    });

    const warnings: string[] = [];
    const errors: string[] = [];

    const allItems: Array<{
      sourceId: number;
      sourceName: string;
      handle: string;
      externalId: string | null;
      url: string;
      title: string;
      summary: string;
      publishedAt: Date | null;
      payload: unknown;
    }> = [];

    for (const source of sources) {
      const config = parseJson<Record<string, unknown>>(source.configJson, {});
      const handle = normalizeXHandle(String(config.handle ?? ""));
      const configuredLimit = Number(config.limit ?? perUser);
      const userLimit = Number.isFinite(configuredLimit) ? Math.max(1, Math.min(configuredLimit, perUser)) : perUser;

      const result = await fetchX({ ...config, handle, limit: userLimit }, source.name);
      for (const warning of result.warnings) {
        warnings.push(`${source.name}: ${warning}`);
      }
      for (const error of result.errors) {
        errors.push(`${source.name}: ${error}`);
      }

      for (const record of result.records) {
        allItems.push({
          sourceId: source.id,
          sourceName: source.name,
          handle,
          externalId: record.externalId ?? null,
          url: record.url,
          title: record.title,
          summary: record.summary ?? "",
          publishedAt: record.publishedAt ?? null,
          payload: record.payload ?? null,
        });
      }
    }

    allItems.sort((a, b) => {
      const aTs = a.publishedAt ? new Date(a.publishedAt).getTime() : 0;
      const bTs = b.publishedAt ? new Date(b.publishedAt).getTime() : 0;
      return bTs - aTs;
    });

    const items = allItems.slice(0, limit);

    const candidates = items.map((item, index) => {
      const content = (item.summary || item.title || "").trim();
      return {
        id: index + 1,
        normalizedUrl: normalizeUrl(item.url),
        title: item.title || "",
        content,
        publishedAt: item.publishedAt,
        simhash: computeSimhash(content),
        embedding: localEmbedding(content),
      };
    });

    const clusters = clusterCandidates(candidates);
    const clusterOutput = clusters.map((cluster, idx) => ({
      clusterId: `C${idx + 1}`,
      primaryIndex: cluster.primaryId - 1,
      memberIndexes: cluster.members.map((member) => member - 1),
      reasons: [...new Set(cluster.reasons)],
    }));

    const itemCluster = new Array(items.length).fill(null).map(() => ({ clusterId: "", isPrimary: false }));
    for (const cluster of clusterOutput) {
      for (const memberIndex of cluster.memberIndexes) {
        itemCluster[memberIndex] = {
          clusterId: cluster.clusterId,
          isPrimary: memberIndex === cluster.primaryIndex,
        };
      }
    }

    let duplicatesCount = 0;
    for (const cluster of clusterOutput) {
      if (cluster.memberIndexes.length > 1) {
        duplicatesCount += cluster.memberIndexes.length - 1;
      }
    }

    reply.json({
      configured: { twitterBearerToken: Boolean(env.TWITTER_BEARER_TOKEN) },
      sources: sources.map((source) => {
        const config = parseJson<Record<string, unknown>>(source.configJson, {});
        return {
          id: source.id,
          name: source.name,
          enabled: source.enabled,
          priority: source.priority,
          handle: normalizeXHandle(String(config.handle ?? "")),
          limit: Number(config.limit ?? 10),
        };
      }),
      fetchedCount: allItems.length,
      returnedCount: items.length,
      warnings,
      errors,
      dedup: {
        clusters: clusterOutput,
        duplicatesCount,
        uniqueCount: clusterOutput.length,
      },
      items: items.map((item, index) => ({
        ...item,
        publishedAt: item.publishedAt ? new Date(item.publishedAt).toISOString() : null,
        dedup: itemCluster[index],
      })),
    });
  });

  router.post("/sources/:sourceId/toggle", async (request, reply) => {
    const sourceId = Number(request.params.sourceId);
    const source = await prisma.source.findUnique({ where: { id: sourceId } });
    if (!source) {
      return reply.status(404).json({ detail: "Source not found" });
    }

    const enabled = ["true", "1", "yes"].includes(String(request.query.enabled ?? "").toLowerCase());
    const updated = await prisma.source.update({ where: { id: sourceId }, data: { enabled } });
    reply.json(parseSource(updated));
  });

  router.delete("/sources/:sourceId", async (request, reply) => {
    const sourceId = Number(request.params.sourceId);
    const source = await prisma.source.findUnique({ where: { id: sourceId } });
    if (!source) {
      return reply.status(404).json({ detail: "Source not found" });
    }

    await prisma.source.delete({ where: { id: sourceId } });
    reply.json({ deleted: true, sourceId });
  });

  router.get("/articles/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 100), 500));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const sortBy = parseSortBy(
      request.query.sortBy,
      new Set(["createdAt", "publishedAt", "id", "jargonScore", "is2026Trend"]),
      "createdAt",
    );
    const sortDir = parseSortDir(request.query.sortDir);
    const includeAllDates = parseBooleanQuery(request.query.includeAllDates) ?? false;

    const where: Prisma.ArticleWhereInput = {};
    if (request.query.topic) {
      where.topic = request.query.topic as Topic;
    }
    if (request.query.status) {
      where.status = request.query.status as ArticleStatus;
    }
    if (request.query.search) {
      where.OR = [
        { title: { contains: String(request.query.search) } },
        { url: { contains: String(request.query.search) } },
      ];
    }
    if (request.query.sourceId) {
      where.sourceId = Number(request.query.sourceId);
    }
    if (request.query.trendPack) {
      const trendPacks = String(request.query.trendPack)
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      if (trendPacks.length === 1) {
        where.trendPack = trendPacks[0];
      } else if (trendPacks.length > 1) {
        where.trendPack = { in: trendPacks };
      }
    }
    const is2026Trend = parseBooleanQuery(request.query.is2026Trend);
    if (is2026Trend !== undefined) {
      where.is2026Trend = is2026Trend;
    }

    const jargonMinRaw = Number(request.query.jargonMin);
    const jargonMaxRaw = Number(request.query.jargonMax);
    const jargonScore: Prisma.FloatNullableFilter = {};
    if (Number.isFinite(jargonMinRaw)) jargonScore.gte = jargonMinRaw;
    if (Number.isFinite(jargonMaxRaw)) jargonScore.lte = jargonMaxRaw;
    if (Object.keys(jargonScore).length > 0) where.jargonScore = jargonScore;

    const now = new Date();
    const windowBounds = ingestionWindowBoundsUtc(now, env.INGEST_LOOKBACK_DAYS);
    const effectiveDateWhere: Prisma.ArticleWhereInput = {
      publishedAt: { gte: windowBounds.startInclusive, lt: windowBounds.endExclusive },
    };
    const finalWhere = includeAllDates ? where : { AND: [where, effectiveDateWhere] };

    const orderBy: Prisma.ArticleOrderByWithRelationInput[] = [];
    if (sortBy === "publishedAt") {
      orderBy.push({ publishedAt: sortDir }, { id: sortDir });
    } else if (sortBy === "jargonScore") {
      orderBy.push({ jargonScore: sortDir }, { publishedAt: "desc" }, { id: "desc" });
    } else if (sortBy === "is2026Trend") {
      orderBy.push({ is2026Trend: sortDir }, { jargonScore: "desc" }, { publishedAt: "desc" }, { id: "desc" });
    } else if (sortBy === "id") {
      orderBy.push({ id: sortDir });
    } else {
      orderBy.push({ createdAt: sortDir }, { id: sortDir });
    }

    const [rows, total] = await Promise.all([
      prisma.article.findMany({ where: finalWhere, orderBy, take: limit, skip: offset }),
      prisma.article.count({ where: finalWhere }),
    ]);

    reply.json({
      items: rows.map(parseArticle),
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
      effectiveWindowUtc: includeAllDates
        ? null
        : {
            startDate: windowBounds.startDate,
            endDate: windowBounds.endDate,
            lookbackDays: env.INGEST_LOOKBACK_DAYS,
          },
    });
  });

  router.get("/articles/:articleId", async (request, reply) => {
    const articleId = Number(request.params.articleId);
    const payload = await loadArticleDetail(articleId);
    if (!payload) return reply.status(404).json({ detail: "Article not found" });
    reply.json(payload);
  });

  router.post("/articles/:articleId/enrich", async (request, reply) => {
    const articleId = Number(request.params.articleId);
    const row = await prisma.article.findUnique({ where: { id: articleId } });
    if (!row) return reply.status(404).json({ detail: "Article not found" });

    await enrichArticle(articleId);

    const payload = await loadArticleDetail(articleId);
    if (!payload) return reply.status(404).json({ detail: "Article not found" });
    reply.json(payload);
  });

  router.post("/articles/enrich/backfill", async (request, reply) => {
    const days = Math.max(0, Math.min(Number((request.body as any)?.days ?? env.INGEST_LOOKBACK_DAYS), 30));
    const limit = Math.max(1, Math.min(Number((request.body as any)?.limit ?? env.ENRICH_MAX_PER_RUN), 2000));
    const concurrency = Math.max(1, Math.min(Number((request.body as any)?.concurrency ?? env.ENRICH_CONCURRENCY), 12));

    const now = new Date();
    const midnightUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const start = new Date(midnightUtc.getTime() - days * 24 * 60 * 60 * 1000);
    const endExclusive = new Date(midnightUtc.getTime() + 24 * 60 * 60 * 1000);

    const candidates = await prisma.article.findMany({
      where: {
        fullText: null,
        publishedAt: { gte: start, lt: endExclusive },
      },
      orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
      take: limit,
    });

    const ids = candidates.map((article) => article.id);
    if (!ids.length) {
      return reply.json({ attempted: 0, filled: 0, stillMissing: 0 });
    }

    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, ids.length) }, async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= ids.length) return;
        await enrichArticle(ids[idx]);
      }
    });
    await Promise.all(workers);

    const filled = await prisma.article.count({ where: { id: { in: ids }, fullText: { not: null } } });
    reply.json({
      attempted: ids.length,
      filled,
      stillMissing: Math.max(0, ids.length - filled),
      windowUtc: {
        startDate: start.toISOString().slice(0, 10),
        endDate: midnightUtc.toISOString().slice(0, 10),
      },
    });
  });

  router.patch("/articles/:articleId/status", async (request, reply) => {
    const articleId = Number(request.params.articleId);
    const row = await prisma.article.findUnique({ where: { id: articleId } });
    if (!row) return reply.status(404).json({ detail: "Article not found" });

    const status = (request.body as any)?.status as ArticleStatus;
    const updated = await prisma.article.update({ where: { id: articleId }, data: { status } });
    reply.json(parseArticle(updated));
  });

  router.get("/article-variants/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 100), 500));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const language = request.query.language ? String(request.query.language).trim().toLowerCase() : undefined;
    const search = request.query.search ? String(request.query.search) : undefined;
    const articleId = request.query.articleId ? Number(request.query.articleId) : undefined;
    const sortBy = parseSortBy(
      request.query.sortBy,
      new Set(["updatedAt", "createdAt", "articlePublishedAt", "id"]),
      "updatedAt",
    );
    const sortDir = parseSortDir(request.query.sortDir);

    const where: Prisma.ArticleVariantWhereInput = {};
    if (language) where.language = language;
    if (Number.isFinite(articleId as any)) where.articleId = articleId;
    if (search) {
      where.OR = [
        { title: { contains: search } },
        { summary: { contains: search } },
      ];
    }

    const orderBy: Prisma.ArticleVariantOrderByWithRelationInput[] = [];
    if (sortBy === "articlePublishedAt") {
      orderBy.push({ article: { publishedAt: sortDir } }, { updatedAt: "desc" }, { id: "asc" });
    } else if (sortBy === "createdAt") {
      orderBy.push({ createdAt: sortDir }, { id: "asc" });
    } else if (sortBy === "id") {
      orderBy.push({ id: sortDir });
    } else {
      orderBy.push({ updatedAt: sortDir }, { id: "asc" });
    }

    const [rows, total] = await Promise.all([
      prisma.articleVariant.findMany({
        where,
        orderBy,
        take: limit,
        skip: offset,
        include: { article: { select: { id: true, title: true, url: true, topic: true, publishedAt: true } } },
      }),
      prisma.articleVariant.count({ where }),
    ]);

    reply.json({
      items: rows.map((row) => ({
        ...row,
        requestJson: undefined,
        responseJson: undefined,
        article: row.article,
      })),
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
    });
  });

  router.get("/article-variants/:variantId", async (request, reply) => {
    const id = String(request.params.variantId || "");
    const row = await prisma.articleVariant.findUnique({
      where: { id },
      include: {
        article: {
          include: { source: true },
        },
      },
    });
    if (!row) return reply.status(404).json({ detail: "Article variant not found" });

    const parsedArticle = parseArticle(row.article);
    const { embedding, ...article } = parsedArticle as any;

    reply.json({
      variant: {
        ...row,
        requestJson: redactSensitive(parseJson(row.requestJson, null)),
        responseJson: redactSensitive(parseJson(row.responseJson, null)),
      },
      article: {
        ...article,
        embeddingSize: embedding ? Number(embedding.length ?? 0) : 0,
      },
      source: parseSource(row.article.source),
    });
  });

  router.post("/local-llm/prompt", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as any;
      const articleId = body.articleId != null && body.articleId !== "" ? Number(body.articleId) : null;
      const includeArticleContext = Boolean(body.includeArticleContext);
      const store = body.store == null ? true : Boolean(body.store);

      const systemPrompt = body.systemPrompt != null ? String(body.systemPrompt) : "";
      const userPrompt = String(body.userPrompt ?? body.prompt ?? "").trim();
      if (!userPrompt) {
        return reply.status(400).json({ detail: "userPrompt is required" });
      }

      assertNoSecretsInJson({ systemPrompt, userPrompt }, "Local LLM prompt");

      const temperature = body.temperature != null ? Number(body.temperature) : undefined;
      const maxTokens = body.maxTokens != null ? Number(body.maxTokens) : undefined;
      const endpointUrl = body.endpointUrl != null ? String(body.endpointUrl) : undefined;
      const model = body.model != null ? String(body.model) : undefined;
      const apiKey = body.apiKey != null ? String(body.apiKey) : undefined;
      const label = body.label != null ? String(body.label) : null;
      const provider = parseLocalPromptProvider(body.provider);

      const article = articleId && Number.isFinite(articleId)
        ? await prisma.article.findUnique({ where: { id: articleId } })
        : null;

      const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
      if (systemPrompt.trim()) {
        messages.push({ role: "system", content: systemPrompt.trim() });
      }
      if (includeArticleContext && article) {
        messages.push({ role: "system", content: `ARTICLE CONTEXT:\n${buildArticleContext(article)}` });
      }
      messages.push({ role: "user", content: userPrompt });

      const startedAt = Date.now();
      try {
        const result =
          provider === "huggingface"
            ? await (async () => {
              const modelId = String(model || env.HUGGINGFACE_MODEL_ID || "").trim();
              const hfApiKey = String(apiKey || env.HUGGINGFACE_API_KEY || "").trim();
              if (!modelId) {
                throw createApiError(400, "Hugging Face model is required", "hf_model_missing");
              }
              if (!hfApiKey) {
                throw createApiError(
                  400,
                  "HUGGINGFACE_API_KEY is missing. Set it in Config & Secrets or choose provider=local.",
                  "hf_api_key_missing",
                );
              }

              const prompt = buildSingleTurnPrompt(messages);
              const output = await runHuggingFacePrompt({
                apiKey: hfApiKey,
                modelId,
                prompt,
                timeoutMs: env.LOCAL_LLM_TIMEOUT_SECONDS * 1000,
                endpointUrl: String(endpointUrl || env.HUGGINGFACE_ENDPOINT_URL || "").trim() || undefined,
                temperature: typeof temperature === "number" && Number.isFinite(temperature) ? temperature : env.HUGGINGFACE_TEMPERATURE,
                topP: env.HUGGINGFACE_TOP_P,
                topK: env.HUGGINGFACE_TOP_K,
                minP: env.HUGGINGFACE_MIN_P,
                maxTokens: typeof maxTokens === "number" && Number.isFinite(maxTokens) ? Math.floor(maxTokens) : undefined,
              });
              const durationMs = Date.now() - startedAt;

              return {
                endpointUrl: String(endpointUrl || env.HUGGINGFACE_ENDPOINT_URL || "https://router.huggingface.co"),
                model: modelId,
                durationMs,
                request: {
                  provider: "huggingface",
                  model: modelId,
                  endpointUrl: String(endpointUrl || env.HUGGINGFACE_ENDPOINT_URL || "").trim() || null,
                  prompt,
                  temperature: typeof temperature === "number" && Number.isFinite(temperature) ? temperature : env.HUGGINGFACE_TEMPERATURE,
                  maxTokens: typeof maxTokens === "number" && Number.isFinite(maxTokens) ? Math.floor(maxTokens) : null,
                },
                response: {
                  provider: "huggingface",
                  content: output,
                },
                content: output,
                reasoning: null as string | null,
              };
            })()
            : await localChatCompletion({
              endpointUrl,
              apiKey,
              model,
              messages,
              temperature,
              maxTokens,
            }).catch((error: unknown) => {
              const message = String(error instanceof Error ? error.message : error);
              if (/econnrefused|connect\s+refused|connection\s+refused/i.test(message)) {
                const target = String(endpointUrl || env.LOCAL_LLM_BASE_URL || "").trim() || "LOCAL_LLM_BASE_URL";
                throw createApiError(
                  503,
                  `Local model endpoint is unreachable at ${target}. Start your local model server, or switch provider to huggingface with HUGGINGFACE_API_KEY.`,
                  "local_llm_unreachable",
                );
              }
              throw error;
            });

        const durationMs = result.durationMs ?? (Date.now() - startedAt);

        const run = store
          ? await prisma.localLlmPromptRun.create({
            data: {
              articleId: article ? article.id : null,
              label,
              status: "success",
              errorMessage: null,
              endpointUrl: result.endpointUrl,
              model: result.model,
              systemPrompt: systemPrompt.trim() || null,
              userPrompt,
              includeArticleContext,
              temperature: typeof temperature === "number" && Number.isFinite(temperature) ? temperature : null,
              maxTokens: typeof maxTokens === "number" && Number.isFinite(maxTokens) ? Math.floor(maxTokens) : null,
              requestJson: stringifyJson(redactSensitive(result.request)),
              responseJson: stringifyJson(redactSensitive(result.response)),
              responseText: result.content,
              durationMs,
            },
          })
          : null;

        reply.json({
          run: run ? { id: run.id, createdAt: run.createdAt } : null,
          provider,
          model: result.model,
          output: { content: result.content, reasoning: result.reasoning },
          durationMs,
          article: article ? { id: article.id, title: article.title, url: article.url } : null,
        });
      } catch (error) {
        const message = String(error instanceof Error ? error.message : error);
        const durationMs = Date.now() - startedAt;
        const normalizedError = httpError(error);
        const run = store
          ? await prisma.localLlmPromptRun.create({
            data: {
              articleId: article ? article.id : null,
              label,
              status: "error",
              errorMessage: String(redactSensitive(normalizedError.message || message)),
              endpointUrl:
                provider === "huggingface"
                  ? String(endpointUrl || env.HUGGINGFACE_ENDPOINT_URL || "https://router.huggingface.co")
                  : String(endpointUrl || env.LOCAL_LLM_BASE_URL || ""),
              model:
                provider === "huggingface"
                  ? String(model || env.HUGGINGFACE_MODEL_ID || "")
                  : String(model || env.LOCAL_LLM_MODEL || ""),
              systemPrompt: systemPrompt.trim() || null,
              userPrompt,
              includeArticleContext,
              temperature: typeof temperature === "number" && Number.isFinite(temperature) ? temperature : null,
              maxTokens: typeof maxTokens === "number" && Number.isFinite(maxTokens) ? Math.floor(maxTokens) : null,
              requestJson: stringifyJson(redactSensitive({ provider, messages })),
              responseJson: null,
              responseText: null,
              durationMs,
            },
          })
          : null;

        return reply.status(normalizedError.statusCode || 500).json({
          detail: String(redactSensitive(normalizedError.message || message)),
          ...(normalizedError.code ? { code: normalizedError.code } : {}),
          run: run ? { id: run.id, createdAt: run.createdAt } : null,
          durationMs,
        });
      }
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/local-llm/runs/page", async (request, reply) => {
    try {
      const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 200));
      const offset = Math.max(0, Number(request.query.offset ?? 0));
      const articleId = request.query.articleId != null ? Number(request.query.articleId) : undefined;
      const status = request.query.status ? String(request.query.status) : undefined;
      const sortBy = parseSortBy(request.query.sortBy, new Set(["createdAt", "durationMs", "id"]), "createdAt");
      const sortDir = parseSortDir(request.query.sortDir);

      const where: Prisma.LocalLlmPromptRunWhereInput = {};
      if (Number.isFinite(articleId as any)) where.articleId = articleId;
      if (status) where.status = status;

      const orderBy: Prisma.LocalLlmPromptRunOrderByWithRelationInput[] = [];
      if (sortBy === "durationMs") {
        orderBy.push({ durationMs: sortDir }, { createdAt: "desc" }, { id: "asc" });
      } else if (sortBy === "id") {
        orderBy.push({ id: sortDir });
      } else {
        orderBy.push({ createdAt: sortDir }, { id: "asc" });
      }

      const [rows, total] = await Promise.all([
        prisma.localLlmPromptRun.findMany({
          where,
          orderBy,
          take: limit,
          skip: offset,
          include: { article: { select: { id: true, title: true, url: true, topic: true, publishedAt: true } } },
        }),
        prisma.localLlmPromptRun.count({ where }),
      ]);

      reply.json({
        items: rows.map((row) => ({
          id: row.id,
          articleId: row.articleId,
          label: row.label,
          status: row.status,
          endpointUrl: row.endpointUrl,
          model: row.model,
          durationMs: row.durationMs,
          createdAt: row.createdAt,
          responsePreview: truncateText(row.responseText || "", 220),
          article: row.article,
        })),
        total,
        limit,
        offset,
        sortBy,
        sortDir,
        hasMore: offset + rows.length < total,
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/local-llm/runs/:runId", async (request, reply) => {
    try {
      const id = String(request.params.runId || "");
      const row = await prisma.localLlmPromptRun.findUnique({
        where: { id },
        include: { article: { select: { id: true, title: true, url: true, topic: true, publishedAt: true } } },
      });
      if (!row) return reply.status(404).json({ detail: "Local LLM run not found" });

      reply.json({
        run: {
          ...row,
          requestJson: redactSensitive(parseJson(row.requestJson, null)),
          responseJson: redactSensitive(parseJson(row.responseJson, null)),
        },
        article: row.article,
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/local-llm/sessions", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as any;
      const articleId = body.articleId != null && body.articleId !== "" ? Number(body.articleId) : null;
      const includeArticleContext = body.includeArticleContext == null ? true : Boolean(body.includeArticleContext);
      const provider = parseLocalPromptProvider(body.provider);

      const systemPrompt = body.systemPrompt != null ? String(body.systemPrompt) : "";
      const titleRaw = body.title != null ? String(body.title).trim() : "";
      assertNoSecretsInJson({ systemPrompt }, "Local LLM session");

      const article = articleId && Number.isFinite(articleId)
        ? await prisma.article.findUnique({ where: { id: articleId } })
        : null;

      const endpointUrl = body.endpointUrl != null
        ? String(body.endpointUrl)
        : provider === "huggingface"
          ? String(env.HUGGINGFACE_ENDPOINT_URL || "https://router.huggingface.co/v1")
          : String(env.LOCAL_LLM_BASE_URL || "");
      const model = body.model != null
        ? String(body.model)
        : provider === "huggingface"
          ? String(env.HUGGINGFACE_MODEL_ID || "")
          : String(env.LOCAL_LLM_MODEL || "");

      const title = titleRaw || (article ? `Chat: ${truncateText(article.title, 64)}` : "Local LLM Chat");
      const session = await prisma.localLlmChatSession.create({
        data: {
          title,
          articleId: article ? article.id : null,
          endpointUrl: String(endpointUrl || ""),
          model: String(model || ""),
          systemPrompt: systemPrompt.trim() || null,
          articleContext: includeArticleContext && article ? buildArticleContext(article) : null,
        },
      });

      reply.json({ session });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/local-llm/sessions/page", async (request, reply) => {
    try {
      const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 200));
      const offset = Math.max(0, Number(request.query.offset ?? 0));
      const articleId = request.query.articleId != null ? Number(request.query.articleId) : undefined;
      const sortBy = parseSortBy(request.query.sortBy, new Set(["updatedAt", "createdAt", "id"]), "updatedAt");
      const sortDir = parseSortDir(request.query.sortDir);

      const where: Prisma.LocalLlmChatSessionWhereInput = {};
      if (Number.isFinite(articleId as any)) where.articleId = articleId;

      const orderBy: Prisma.LocalLlmChatSessionOrderByWithRelationInput[] = [];
      if (sortBy === "createdAt") {
        orderBy.push({ createdAt: sortDir }, { id: "asc" });
      } else if (sortBy === "id") {
        orderBy.push({ id: sortDir });
      } else {
        orderBy.push({ updatedAt: sortDir }, { id: "asc" });
      }

      const [rows, total] = await Promise.all([
        prisma.localLlmChatSession.findMany({
          where,
          orderBy,
          take: limit,
          skip: offset,
          include: {
            _count: { select: { messages: true } },
            article: { select: { id: true, title: true, url: true, topic: true, publishedAt: true } },
          },
        }),
        prisma.localLlmChatSession.count({ where }),
      ]);

      reply.json({
        items: rows.map((row) => ({
          id: row.id,
          title: row.title,
          articleId: row.articleId,
          endpointUrl: row.endpointUrl,
          model: row.model,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          messageCount: (row as any)._count?.messages ?? 0,
          article: row.article,
        })),
        total,
        limit,
        offset,
        sortBy,
        sortDir,
        hasMore: offset + rows.length < total,
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/local-llm/sessions/:sessionId", async (request, reply) => {
    try {
      const id = String(request.params.sessionId || "");
      const session = await prisma.localLlmChatSession.findUnique({
        where: { id },
        include: {
          messages: { orderBy: { createdAt: "asc" } },
          article: { select: { id: true, title: true, url: true, topic: true, publishedAt: true, summary: true } },
        },
      });
      if (!session) return reply.status(404).json({ detail: "Local LLM session not found" });

      reply.json({
        session: {
          ...session,
          articleContext: session.articleContext ? truncateText(session.articleContext, 12000) : null,
        },
        messages: (session.messages || []).map((msg) => ({
          ...msg,
          requestJson: redactSensitive(parseJson(msg.requestJson, null)),
          responseJson: redactSensitive(parseJson(msg.responseJson, null)),
        })),
        article: session.article,
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/local-llm/sessions/:sessionId/messages", async (request, reply) => {
    try {
      const id = String(request.params.sessionId || "");
      const body = (request.body ?? {}) as any;
      const content = String(body.content ?? "").trim();
      if (!content) return reply.status(400).json({ detail: "content is required" });

      assertNoSecretsInJson({ content }, "Local LLM chat message");

      const temperature = body.temperature != null ? Number(body.temperature) : undefined;
      const maxTokens = body.maxTokens != null ? Number(body.maxTokens) : undefined;

      const session = await prisma.localLlmChatSession.findUnique({ where: { id } });
      if (!session) return reply.status(404).json({ detail: "Local LLM session not found" });

      await prisma.localLlmChatMessage.create({
        data: {
          sessionId: session.id,
          role: "user",
          content,
        },
      });

      const history = await prisma.localLlmChatMessage.findMany({
        where: { sessionId: session.id },
        orderBy: { createdAt: "asc" },
      });

      const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
      if (session.systemPrompt) {
        messages.push({ role: "system", content: session.systemPrompt });
      }
      if (session.articleContext) {
        messages.push({ role: "system", content: `ARTICLE CONTEXT:\n${truncateText(session.articleContext, 12000)}` });
      }
      for (const msg of history) {
        if (msg.role === "user" || msg.role === "assistant") {
          messages.push({ role: msg.role as any, content: msg.content });
        }
      }

      const completion = await localChatCompletion({
        endpointUrl: session.endpointUrl,
        apiKey:
          String(session.endpointUrl || "").toLowerCase().includes("huggingface.co")
            ? String(env.HUGGINGFACE_API_KEY || "")
            : undefined,
        model: session.model,
        messages,
        temperature,
        maxTokens,
      });

      const assistant = await prisma.localLlmChatMessage.create({
        data: {
          sessionId: session.id,
          role: "assistant",
          content: completion.content,
          requestJson: stringifyJson(redactSensitive(completion.request)),
          responseJson: stringifyJson(redactSensitive(completion.response)),
          durationMs: completion.durationMs,
        },
      });

      reply.json({
        assistant: {
          ...assistant,
          requestJson: undefined,
          responseJson: undefined,
        },
        output: { content: completion.content, reasoning: completion.reasoning },
        durationMs: completion.durationMs,
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/clusters/:clusterId", async (request, reply) => {
    const clusterId = Number(request.params.clusterId);
    const cluster = await prisma.dedupCluster.findUnique({ where: { id: clusterId } });
    if (!cluster) return reply.status(404).json({ detail: "Cluster not found" });

    const articles = await prisma.article.findMany({ where: { clusterId }, orderBy: { id: "asc" }, select: { id: true } });
    reply.json({
      clusterId: cluster.id,
      primaryArticleId: cluster.primaryArticleId,
      articleIds: articles.map((item) => item.id),
    });
  });

  router.post("/pipeline/run", async (request, reply) => {
    const body = (request.body ?? {}) as { forcePost?: boolean; outputLanguage?: "en" | "tr" };
    const outcome = await runPipeline({
      trigger: RunTrigger.api,
      // Manual/API-triggered runs should execute immediately and not be gated by polling cadence.
      respectPolling: false,
      forcePost: Boolean(body.forcePost),
      outputLanguage: body.outputLanguage,
    });
    reply.json(outcome);
  });

  router.post("/pipeline/run/async", async (request, reply) => {
    const body = (request.body ?? {}) as { forcePost?: boolean; outputLanguage?: "en" | "tr" };
    const runId = crypto.randomUUID();
    runPipeline({
      trigger: RunTrigger.api,
      // Manual/API-triggered runs should execute immediately and not be gated by polling cadence.
      respectPolling: false,
      forcePost: Boolean(body.forcePost),
      outputLanguage: body.outputLanguage,
      runId,
    }).catch(() => null);

    reply.json({
      runId,
      status: "running",
      itemsIngested: 0,
      itemsNormalized: 0,
      duplicatesCount: 0,
      selectedCount: 0,
      errorsCount: 0,
      generatedPostId: null,
    });
  });

  router.get("/pipeline/runs/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 200));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const sortBy = parseSortBy(request.query.sortBy, new Set(["startedAt", "finishedAt", "status", "id"]), "startedAt");
    const sortDir = parseSortDir(request.query.sortDir);

    const orderBy: Prisma.PipelineRunOrderByWithRelationInput[] = [];
    if (sortBy === "finishedAt") {
      orderBy.push({ finishedAt: sortDir }, { startedAt: "desc" });
    } else if (sortBy === "status") {
      orderBy.push({ status: sortDir }, { startedAt: "desc" });
    } else if (sortBy === "id") {
      orderBy.push({ id: sortDir });
    } else {
      orderBy.push({ startedAt: sortDir });
    }

    const [rows, total] = await Promise.all([
      prisma.pipelineRun.findMany({ orderBy, take: limit, skip: offset }),
      prisma.pipelineRun.count(),
    ]);

    reply.json({
      items: rows.map((item) => ({ ...item, summaryJson: parseJson(item.summaryJson, {}) })),
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
    });
  });

  router.get("/pipeline/runs/:runId", async (request, reply) => {
    const run = await prisma.pipelineRun.findUnique({ where: { id: request.params.runId } });
    if (!run) return reply.status(404).json({ detail: "Pipeline run not found" });
    reply.json({ ...run, summaryJson: parseJson(run.summaryJson, {}) });
  });

  router.get("/pipeline/runs/:runId/output", async (request, reply) => {
    const run = await prisma.pipelineRun.findUnique({ where: { id: request.params.runId } });
    if (!run) return reply.status(404).json({ detail: "Pipeline run not found" });

    const summary = parseJson<any>(run.summaryJson, {});
    const generatedPostId = Number(summary.generatedPostId ?? summary.generated_post_id ?? 0);

    let post: any = null;
    let selectedArticles: any[] = [];
    let newsletter: { documentId: string; collectionId: string } | null = null;

    if (generatedPostId) {
      const dailyPost = await prisma.dailyPost.findUnique({ where: { id: generatedPostId } });
      if (dailyPost) {
        const items = await prisma.dailyPostItem.findMany({
          where: { postId: dailyPost.id },
          orderBy: { position: "asc" },
        });

        const articles = await Promise.all(
          items.map(async (item) => prisma.article.findUnique({ where: { id: item.articleId } })),
        );
        selectedArticles = articles
          .filter(Boolean)
          .map((article) => ({
            id: article!.id,
            title: article!.title,
            url: article!.url,
            summary: article!.summary || "",
            topic: article!.topic,
            language: article!.language,
            publishedAt: article!.publishedAt,
          }));

        post = {
          ...dailyPost,
          metadataJson: parseJson(dailyPost.metadataJson, {}),
          items,
        };

        const doc = await newsletterStore().findDocumentByDailyPostId(dailyPost.id);
        if (doc) {
          const collections = doc.newsletter?.news_collections || [];
          const firstCollectionId = collections[0]?.collection_id || `collection-${doc.post_date}`;
          newsletter = { documentId: doc.id, collectionId: firstCollectionId };
        }
      }
    }

    reply.json({
      run: { ...run, summaryJson: summary },
      post,
      selectedArticles,
      newsletter,
    });
  });

  router.post("/pipeline/runs/:runId/recover", async (request, reply) => {
    try {
      const failedRun = await prisma.pipelineRun.findUnique({ where: { id: request.params.runId } });
      if (!failedRun) {
        return reply.status(400).json({
          detail: `Pipeline run not found for recovery: ${request.params.runId}`,
          code: "pipeline_run_not_found",
        });
      }
      if (failedRun.status !== RunStatus.failed) {
        return reply.status(409).json({
          detail: `Only failed runs can be recovered (run ${failedRun.id} is ${failedRun.status}).`,
          code: "pipeline_run_not_failed",
        });
      }

      const body = (request.body ?? {}) as { forcePost?: boolean; outputLanguage?: "en" | "tr" };
      const recoveredAt = new Date().toISOString();
      const recoveryReason = "manual_recover_endpoint";
      const outcome = await runPipeline({
        trigger: RunTrigger.api,
        // Recovery should re-run now, regardless of source polling intervals.
        respectPolling: false,
        forcePost: Boolean(body.forcePost),
        outputLanguage: body.outputLanguage,
        runId: crypto.randomUUID(),
      });

      const summary = parseJson<Record<string, unknown>>(failedRun.summaryJson, {});
      const existingRecovery =
        summary.recovery && typeof summary.recovery === "object" && !Array.isArray(summary.recovery)
          ? (summary.recovery as Record<string, unknown>)
          : {};

      await prisma.pipelineRun.update({
        where: { id: failedRun.id },
        data: {
          summaryJson: stringifyJson({
            ...summary,
            recovery: {
              ...existingRecovery,
              recoveredByRunId: outcome.runId,
              recoveredAt,
              recoveryReason,
            },
          }),
        },
      });

      await prisma.pipelineLog.create({
        data: {
          runId: failedRun.id,
          level: "info",
          step: "run",
          message: "Run recovered via /pipeline/runs/:runId/recover endpoint.",
          payloadJson: stringifyJson({
            recoveryReason,
            recoveredAt,
            recoveredByRunId: outcome.runId,
          }),
        },
      });

      return reply.json({
        recoveredFromRunId: failedRun.id,
        recoveredAt,
        recoveryReason,
        run: outcome,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  router.get("/pipeline/runs/:runId/logs/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 200), 2000));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const where: Prisma.PipelineLogWhereInput = { runId: request.params.runId };
    if (request.query.level) where.level = String(request.query.level);
    const sortDir = parseSortDir(request.query.sortDir ?? "asc");

    const [rows, total] = await Promise.all([
      prisma.pipelineLog.findMany({ where, orderBy: { ts: sortDir }, take: limit, skip: offset }),
      prisma.pipelineLog.count({ where }),
    ]);

    reply.json({
      items: rows.map((row) => ({ ...row, payloadJson: parseJson(row.payloadJson, null) })),
      total,
      limit,
      offset,
      sortBy: "ts",
      sortDir,
      hasMore: offset + rows.length < total,
    });
  });

  router.get("/system/logs/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 200), 2000));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const sortBy = parseSortBy(request.query.sortBy, new Set(["ts", "level", "step", "sourceId"]), "ts");
    const sortDir = parseSortDir(request.query.sortDir);

    const where: Prisma.PipelineLogWhereInput = {};
    if (request.query.runId) where.runId = String(request.query.runId);
    if (request.query.level) where.level = String(request.query.level);
    if (request.query.step) where.step = String(request.query.step);
    if (request.query.sourceId) where.sourceId = Number(request.query.sourceId);

    const orderBy: Prisma.PipelineLogOrderByWithRelationInput[] = [];
    if (sortBy === "level") {
      orderBy.push({ level: sortDir }, { ts: "desc" });
    } else if (sortBy === "step") {
      orderBy.push({ step: sortDir }, { ts: "desc" });
    } else if (sortBy === "sourceId") {
      orderBy.push({ sourceId: sortDir }, { ts: "desc" });
    } else {
      orderBy.push({ ts: sortDir }, { id: "desc" });
    }

    const [rows, total] = await Promise.all([
      prisma.pipelineLog.findMany({ where, orderBy, take: limit, skip: offset }),
      prisma.pipelineLog.count({ where }),
    ]);

    reply.json({
      items: rows.map((row) => ({ ...row, payloadJson: parseJson(row.payloadJson, null) })),
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
    });
  });

  router.get("/system/logs/recent", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 200), 2000));
    const where: Prisma.PipelineLogWhereInput = {};
    if (request.query.runId) where.runId = String(request.query.runId);
    if (request.query.level) where.level = String(request.query.level);
    if (request.query.step) where.step = String(request.query.step);
    if (request.query.sourceId !== undefined) {
      const sourceId = Number(request.query.sourceId);
      if (Number.isFinite(sourceId) && sourceId > 0) {
        where.sourceId = sourceId;
      }
    }
    const rows = await prisma.pipelineLog.findMany({ where, orderBy: { ts: "desc" }, take: limit });
    reply.json(rows.map((row) => ({ ...row, payloadJson: parseJson(row.payloadJson, null) })));
  });

  router.get("/system/metrics", async (request, reply) => {
    const days = Math.max(1, Math.min(Number(request.query.days ?? 14), 90));
    const cutoff = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000);

    const [articles, runs, logs] = await Promise.all([
      prisma.article.findMany({ where: { createdAt: { gte: cutoff } }, select: { createdAt: true, topic: true, status: true } }),
      prisma.pipelineRun.findMany({ where: { startedAt: { gte: cutoff } }, select: { startedAt: true, status: true, summaryJson: true } }),
      prisma.pipelineLog.findMany({ where: { ts: { gte: cutoff } }, select: { level: true } }),
    ]);

    const byDay = new Map<string, { articles: number; success: number; failed: number }>();
    const topicDist = new Map<string, number>();
    const statusDist = new Map<string, number>();
    const levelDist = new Map<string, number>();

    for (let idx = 0; idx < days; idx += 1) {
      const day = new Date(cutoff.getTime() + idx * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      byDay.set(day, { articles: 0, success: 0, failed: 0 });
    }

    for (const article of articles) {
      const day = article.createdAt.toISOString().slice(0, 10);
      const bucket = byDay.get(day);
      if (bucket) bucket.articles += 1;
      topicDist.set(article.topic, (topicDist.get(article.topic) ?? 0) + 1);
      statusDist.set(article.status, (statusDist.get(article.status) ?? 0) + 1);
    }

    let recoveredSteps = 0;
    let failedSteps = 0;
    let totalRetryAttempts = 0;

    for (const run of runs) {
      const day = run.startedAt.toISOString().slice(0, 10);
      const bucket = byDay.get(day);
      if (bucket) {
        if (run.status === RunStatus.success) bucket.success += 1;
        else bucket.failed += 1;
      }

      const summary = parseJson<any>(run.summaryJson, {});
      const recovery = summary.recovery || {};
      recoveredSteps += Number(recovery.recoveredSteps || 0);
      failedSteps += Number(recovery.failedSteps || 0);
      totalRetryAttempts += Number(recovery.totalRetryAttempts || 0);
    }

    for (const log of logs) {
      levelDist.set(log.level, (levelDist.get(log.level) ?? 0) + 1);
    }

    reply.json({
      days,
      articlesByDay: [...byDay.entries()].map(([label, value]) => ({ label, value: value.articles })),
      runsByDay: [...byDay.entries()].map(([label, value]) => ({ label, success: value.success, failed: value.failed })),
      topicDistribution: [...topicDist.entries()].map(([label, value]) => ({ label, value })),
      statusDistribution: [...statusDist.entries()].map(([label, value]) => ({ label, value })),
      logLevelDistribution: [...levelDist.entries()].map(([label, value]) => ({ label, value })),
      recovery: {
        recoveredSteps,
        failedSteps,
        totalRetryAttempts,
      },
    });
  });

  router.get("/system/recovery", async (request, reply) => {
    const days = Math.max(1, Math.min(Number(request.query.days ?? 14), 90));
    const cutoff = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000);
    const runs = await prisma.pipelineRun.findMany({ where: { startedAt: { gte: cutoff } }, select: { summaryJson: true } });

    let recoveredSteps = 0;
    let failedSteps = 0;
    let totalRetryAttempts = 0;
    const byStep = new Map<string, { recoveredCount: number; failedCount: number; retryAttempts: number }>();

    for (const run of runs) {
      const summary = parseJson<any>(run.summaryJson, {});
      const recovery = summary.recovery || {};
      recoveredSteps += Number(recovery.recoveredSteps || 0);
      failedSteps += Number(recovery.failedSteps || 0);
      totalRetryAttempts += Number(recovery.totalRetryAttempts || 0);

      const events = Array.isArray(recovery.events) ? recovery.events : [];
      for (const event of events) {
        const step = String(event.step || "unknown");
        const item = byStep.get(step) ?? { recoveredCount: 0, failedCount: 0, retryAttempts: 0 };
        const attempts = Number(event.attempts || 1);
        item.retryAttempts += Math.max(0, attempts - 1);
        if (event.status === "recovered") item.recoveredCount += 1;
        if (event.status === "failed") item.failedCount += 1;
        byStep.set(step, item);
      }
    }

    reply.json({
      days,
      recoveredSteps,
      failedSteps,
      totalRetryAttempts,
      byStep: [...byStep.entries()].map(([step, values]) => ({ step, ...values })),
    });
  });

  router.get("/posts/latest", async (_, reply) => {
    const post = await prisma.dailyPost.findFirst({ orderBy: { postDate: "desc" } });
    if (!post) return reply.json(null);

    const items = await prisma.dailyPostItem.findMany({ where: { postId: post.id }, orderBy: { position: "asc" } });
    reply.json({
      ...post,
      metadataJson: parseJson(post.metadataJson, {}),
      items,
    });
  });

  router.get("/posts/:postDate", async (request, reply) => {
    const post = await prisma.dailyPost.findUnique({ where: { postDate: request.params.postDate } });
    if (!post) return reply.status(404).json({ detail: "Post not found" });

    const items = await prisma.dailyPostItem.findMany({ where: { postId: post.id }, orderBy: { position: "asc" } });
    reply.json({
      ...post,
      metadataJson: parseJson(post.metadataJson, {}),
      items,
    });
  });

  router.get("/newsletter/documents/latest", async (_, reply) => {
    reply.json(await newsletterStore().latestDocument());
  });

  router.get("/newsletter/documents/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 20), 200));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const status = request.query.status ? String(request.query.status) : undefined;
    const language = request.query.language ? String(request.query.language).trim().toLowerCase() : "";
    const sortBy = parseSortBy(request.query.sortBy, new Set(["updated_at", "post_date", "created_at"]), "updated_at") as
      | "updated_at"
      | "post_date"
      | "created_at";
    const sortDir = parseSortDir(request.query.sortDir) as "asc" | "desc";

    // Default path: return paged docs straight from store (fast path).
    if (!language) {
      const { items, total } = await newsletterStore().listDocuments(status, limit, offset, sortBy, sortDir);
      return reply.json({ items, total, limit, offset, sortBy, sortDir, hasMore: offset + items.length < total });
    }

    // Language filter requires inspecting JSON; fetch a larger slice and filter in-memory (local-first scale).
    const { items } = await newsletterStore().listDocuments(status, 5000, 0, sortBy, sortDir);
    const filtered = items.filter((doc) => {
      const collections = (doc.newsletter?.news_collections || []) as any[];
      return collections.some((col) => (col?.language_variants || []).some((v: any) => String(v?.language || "").toLowerCase() === language));
    });
    const paged = filtered.slice(offset, offset + limit);
    return reply.json({
      items: paged,
      total: filtered.length,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + paged.length < filtered.length,
    });
  });

  router.get("/newsletter/documents/:documentId", async (request, reply) => {
    const doc = await newsletterStore().getDocument(request.params.documentId);
    if (!doc) return reply.status(404).json({ detail: "Newsletter document not found" });
    reply.json(doc);
  });

  router.get("/newsletter/documents/:documentId/versions", async (request, reply) => {
    try {
      const limit = Math.max(1, Math.min(Number(request.query.limit ?? 20), 200));
      const offset = Math.max(0, Number(request.query.offset ?? 0));
      const sortDir = parseSortDir(request.query.sortDir) as "asc" | "desc";
      const { items, total } = await newsletterStore().listVersions({
        documentId: request.params.documentId,
        collectionId: request.query.collectionId ? String(request.query.collectionId) : undefined,
        language: request.query.language ? String(request.query.language) : undefined,
        limit,
        offset,
        sortDir,
      });
      reply.json({ items, total, limit, offset, sortDir, hasMore: offset + items.length < total });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/save-draft", async (request, reply) => {
    try {
      const body = request.body as any;
      reply.json(await newsletterStore().saveDraft({
        documentId: request.params.documentId,
        collectionId: body.collectionId,
        language: body.language,
        headline: body.headline,
        contentMarkdown: body.contentMarkdown,
        contentText: body.contentText,
        tone: body.tone,
        contextLevel: body.contextLevel,
        note: body.note,
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/refine", async (request, reply) => {
    try {
      const body = request.body as any;
      reply.json(await newsletterStore().refineWithChatbot({
        documentId: request.params.documentId,
        collectionId: body.collectionId,
        sourceLanguage: body.sourceLanguage,
        targetLanguage: body.targetLanguage,
        tone: body.tone,
        contextLevel: body.contextLevel,
        userInstruction: body.userInstruction,
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/approve-convert-tr", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as any;
      const documentId = request.params.documentId;
      const collectionId = String(body.collectionId || "").trim();
      if (!collectionId) {
        return reply.status(400).json({ detail: "collectionId is required" });
      }

      const tone = String(body.tone || "playful").trim().toLowerCase() || "playful";
      const contextLevel = String(body.contextLevel || "turkish,standard,automotive,ev").trim().toLowerCase() || "turkish,standard,automotive,ev";
      const userInstruction = body.userInstruction ?? "";
      const sourceLanguage = String(body.sourceLanguage || "en").trim().toLowerCase() || "en";

      const store = newsletterStore();

      // 1) Authorize the English draft variant (per user approval).
      await store.authorize(documentId, "approve_convert_tr", { collectionId, language: "en" });

      // 2) Create/refresh the Turkish newsletter variant (preauth) from the approved English draft.
      const doc = await store.refineWithChatbot({
        documentId,
        collectionId,
        sourceLanguage,
        targetLanguage: "tr",
        tone,
        contextLevel,
        userInstruction,
      });

      // 3) Persist Turkish per-article variants (Turkish news) for the collection.
      const collection = doc.newsletter?.news_collections?.find((item) => item.collection_id === collectionId) as any;
      const news = Array.isArray(collection?.news) ? collection.news : [];
      const articleIds = news.map((item: any) => Number(item?.article_id || 0)).filter((id: number) => id > 0);
      const articleLimitRaw = Number(body.articleLimit ?? body.maxArticles ?? 0);
      const articleLimit = Number.isFinite(articleLimitRaw) ? Math.max(0, Math.floor(articleLimitRaw)) : 0;
      const effectiveArticleIds = articleLimit > 0 ? articleIds.slice(0, articleLimit) : articleIds;

      const runId = String((doc as any).pipeline_run_id || "").trim();
      const runExists = runId ? Boolean(await prisma.pipelineRun.findUnique({ where: { id: runId }, select: { id: true } })) : false;
      const logToRun = async (entry: { level: "info" | "warning" | "error"; step: string; message: string; payload?: unknown }) => {
        if (!runExists) return;
        await prisma.pipelineLog.create({
          data: {
            runId,
            level: entry.level,
            step: entry.step,
            message: String(redactSensitive(entry.message)),
            payloadJson: entry.payload ? stringifyJson(redactSensitive(entry.payload)) : null,
          },
        });
      };

      await logToRun({
        level: "info",
        step: "turkish_news",
        message: "Approve & convert to Turkish started",
        payload: { documentId, collectionId, articleIdsCount: effectiveArticleIds.length },
      });

      const articles = await prisma.article.findMany({ where: { id: { in: effectiveArticleIds } } });
      const errors: string[] = [];
      let upserted = 0;

      for (const article of articles) {
        try {
          const result = await generateArticleVariant({
            article,
            sourceLanguage: sourceLanguage || String(article.language || "en"),
            targetLanguage: "tr",
            tone,
            contextLevel,
          });

          await prisma.articleVariant.upsert({
            where: { articleId_language: { articleId: article.id, language: "tr" } },
            create: {
              articleId: article.id,
              sourceLanguage: sourceLanguage || String(article.language || "en"),
              language: "tr",
              tone,
              contextLevel,
              title: result.output.title,
              summary: result.output.summary,
              fullText: null,
              provider: result.provider,
              requestJson: stringifyJson(redactSensitive(result.request)),
              responseJson: stringifyJson(redactSensitive(result.response)),
            },
            update: {
              sourceLanguage: sourceLanguage || String(article.language || "en"),
              tone,
              contextLevel,
              title: result.output.title,
              summary: result.output.summary,
              provider: result.provider,
              requestJson: stringifyJson(redactSensitive(result.request)),
              responseJson: stringifyJson(redactSensitive(result.response)),
            },
          });

          upserted += 1;
          await logToRun({
            level: "info",
            step: "turkish_news",
            message: `Turkish news variant upserted (articleId=${article.id})`,
          });
        } catch (error) {
          const message = String(error instanceof Error ? error.message : error);
          errors.push(message);
          await logToRun({
            level: "warning",
            step: "turkish_news",
            message: `Turkish news variant failed (articleId=${article.id})`,
            payload: { error: message },
          });
        }
      }

      await logToRun({
        level: errors.length ? "warning" : "info",
        step: "turkish_news",
        message: "Approve & convert to Turkish completed",
        payload: { upserted, errorsCount: errors.length },
      });

      if (runExists) {
        await markSourcesFetchedForRun(runId, "approve_convert_tr");
      }

      reply.json({
        document: doc,
        turkishNews: {
          language: "tr",
          processed: effectiveArticleIds.length,
          upserted,
          errors: errors.map((value) => String(redactSensitive(value))).slice(0, 20),
        },
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/authorize", async (request, reply) => {
    try {
      const body = request.body as any;
      const doc = await newsletterStore().authorize(
        request.params.documentId,
        body?.note,
        body?.collectionId || body?.language
          ? {
            collectionId: body?.collectionId ? String(body.collectionId) : undefined,
            language: body?.language ? String(body.language) : undefined,
          }
          : undefined,
      );

      const runId = String((doc as any).pipeline_run_id || "").trim();
      if (runId) {
        await markSourcesFetchedForRun(runId, "authorize");
      }

      reply.json(doc);
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/post-to-x", async (request, reply) => {
    try {
      const body = request.body as any;
      reply.json(await newsletterStore().postDocumentToX({
        documentId: request.params.documentId,
        collectionId: body.collectionId,
        language: body.language,
        note: body.note,
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/manual-posted", async (request, reply) => {
    try {
      reply.json(await newsletterStore().markManualPosted(request.params.documentId, (request.body as any)?.note));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/delete", async (request, reply) => {
    try {
      reply.json(await newsletterStore().markDeleted(request.params.documentId, (request.body as any)?.note));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/newsletter/documents/:documentId/rollback", async (request, reply) => {
    try {
      const body = request.body as any;
      reply.json(await newsletterStore().rollbackToVersion({
        documentId: request.params.documentId,
        versionId: body.versionId,
        note: body.note,
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/stats", async (_, reply) => {
    const [sources, articles, runs, duplicates] = await Promise.all([
      prisma.source.count(),
      prisma.article.count(),
      prisma.pipelineRun.count(),
      prisma.article.count({ where: { status: ArticleStatus.duplicate } }),
    ]);
    reply.json({ sources, articles, runs, duplicates });
  });

  router.use((error: unknown, _request: Request, reply: Response, _next: () => void) => {
    sendError(reply, error);
  });

  return router;
}
