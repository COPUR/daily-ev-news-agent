import axios from "axios";
import { Router } from "express";
import { SourceType } from "../domain/persistence.js";
import { env } from "../config/env.js";
import { pingDatabase } from "../infrastructure/mongodb/connection.js";
import { ArticleModel, NewsletterDocumentModel, PipelineLogModel, PipelineRunModel, SourceModel } from "../infrastructure/mongodb/models.js";
import { newsletterService } from "../services/newsletter/index.js";
import { schedulerStatus } from "../services/scheduler.js";
import { getRuntimeSecretsReadiness } from "../services/runtimeAdmin.js";
import { getEventOutboxDispatcher } from "../services/eventing/outbox.js";

type HealthStatus = "ok" | "warn" | "fail" | "skip";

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

export function createHealthRouter() {
  const router = Router();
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
      const [database, sources, articles, runs] = await Promise.all([
        pingDatabase(),
        SourceModel.countDocuments(),
        ArticleModel.countDocuments(),
        PipelineRunModel.countDocuments(),
      ]);
      return { sources, articles, runs, ...database };
    });
    addCheck({
      id: "database.mongodb",
      category: "storage",
      status: dbHealth.ok ? "ok" : "fail",
      latencyMs: dbHealth.latencyMs,
      configured: true,
      message: dbHealth.ok ? `MongoDB ${dbHealth.data?.topology || "transactional"} writable endpoint reachable` : "Database probe failed",
      details: dbHealth.ok ? dbHealth.data : { error: dbHealth.error },
    });

    const runtimeSecrets = await timedProbe(() => getRuntimeSecretsReadiness());
    const runtimeSecretsData = runtimeSecrets.ok ? runtimeSecrets.data : undefined;
    const persistedSecretCount = runtimeSecretsData?.persistedSecretCount ?? null;
    const masterKeyConfigured = runtimeSecretsData?.masterKeyConfigured ?? false;
    const unreadablePersistedSecrets = Number(persistedSecretCount || 0) > 0 && !masterKeyConfigured;
    addCheck({
      id: "security.runtime_secrets",
      category: "security",
      status: !runtimeSecrets.ok || unreadablePersistedSecrets ? "fail" : "ok",
      configured: masterKeyConfigured,
      latencyMs: runtimeSecrets.latencyMs,
      message: !runtimeSecrets.ok
        ? "Runtime secret readiness check failed"
        : unreadablePersistedSecrets
          ? "Persisted runtime secrets cannot be decrypted: RUNTIME_SECRETS_MASTER_KEY is missing"
          : persistedSecretCount
            ? "Persisted runtime secrets can be decrypted"
            : "No persisted runtime secrets require decryption",
      details: runtimeSecrets.ok
        ? { persistedSecretCount, masterKeyConfigured }
        : { error: runtimeSecrets.error },
    });

    const outboxDispatcher = getEventOutboxDispatcher().getStatus();
    const outboxDisabled = !env.EVENT_OUTBOX_ENABLED || !env.EVENT_OUTBOX_DISPATCHER_ENABLED;
    addCheck({
      id: "eventing.outbox_dispatcher",
      category: "eventing",
      status: outboxDisabled ? (env.NODE_ENV === "production" ? "fail" : "warn") : "ok",
      configured: !outboxDisabled,
      message: outboxDisabled
        ? env.NODE_ENV === "production"
          ? "Outbox dispatcher is disabled in production"
          : "Outbox dispatcher is disabled for local or development work"
        : "Outbox dispatcher enabled",
      details: {
        environment: env.NODE_ENV,
        eventOutboxEnabled: env.EVENT_OUTBOX_ENABLED,
        dispatcherEnabled: env.EVENT_OUTBOX_DISPATCHER_ENABLED,
        started: outboxDispatcher.started,
        brokerProvider: outboxDispatcher.brokerProvider,
      },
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
        NewsletterDocumentModel.countDocuments(),
        NewsletterDocumentModel.findOne({}).sort({ updatedAt: -1 }).lean(),
      ]);
      return {
        store: "mongodb",
        totalDocuments: total,
        latestDocumentId: latest?._id ?? null,
        latestUpdatedAt: latest?.updatedAt?.toISOString?.() ?? null,
      };
    });
    addCheck({
      id: "storage.newsletter_store",
      category: "storage",
      status: newsletterHealth.ok ? "ok" : "fail",
      configured: true,
      latencyMs: newsletterHealth.latencyMs,
      message: newsletterHealth.ok ? "Newsletter aggregate store reachable (MongoDB)" : "Newsletter store unavailable",
      details: newsletterHealth.ok ? newsletterHealth.data : { error: newsletterHealth.error },
    });

    const sourceDistribution = await timedProbe(async () => {
      const sources = await SourceModel.find({}).sort({ priority: 1, _id: 1 })
        .select({ sourceType: 1, enabled: 1, lastFetchedAt: 1, pollingMinutes: 1, name: 1 }).lean() as Array<Record<string, any>>;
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

    const latestRun = await timedProbe(async () => PipelineRunModel.findOne({}).sort({ startedAt: -1 }).lean());
    addCheck({
      id: "pipeline.latest_run",
      category: "pipeline",
      status: latestRun.ok ? "ok" : "warn",
      configured: true,
      latencyMs: latestRun.latencyMs,
      message: latestRun.ok ? "Latest pipeline run resolved" : "Could not load latest pipeline run",
      details: latestRun.ok
        ? {
          runId: latestRun.data?._id ?? null,
          status: latestRun.data?.status ?? null,
          startedAt: latestRun.data?.startedAt ?? null,
          finishedAt: latestRun.data?.finishedAt ?? null,
        }
        : { error: latestRun.error },
    });

    const scraperSanity = await timedProbe(async () => {
      const scrapeSources = await SourceModel.find({ enabled: true, sourceType: SourceType.scrape })
        .sort({ priority: 1, _id: 1 }).select({ _id: 1, name: 1 }).lean() as Array<{ _id: unknown; name: string }>;
      if (!scrapeSources.length) {
        return {
          enabledScrapeSources: 0,
          successfulSources: 0,
          blockedSources: [] as string[],
          errorSources: [] as string[],
          sampleIssues: [] as Array<{ sourceId: string; sourceName: string; ts: string; level: string; message: string }>,
        };
      }

      const sourceIds = scrapeSources.map((source) => source._id);
      const sourceNameById = new Map(scrapeSources.map((source) => [String(source._id), source.name]));
      const logs = await PipelineLogModel.find({ step: "ingestion", sourceId: { $in: sourceIds } })
        .sort({ ts: -1 }).limit(800).lean() as Array<Record<string, any>>;

      const successfulSourceIds = new Set<string>();
      const blockedSourceIds = new Set<string>();
      const errorSourceIds = new Set<string>();
      const sampleIssues: Array<{ sourceId: string; sourceName: string; ts: string; level: string; message: string }> = [];

      for (const row of logs) {
        const sourceId = String(row.sourceId || "");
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

      const toNames = (ids: Set<string>) =>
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
      const doc = await newsletterService().latestDocument();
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
        ? await PipelineLogModel.find({ runId: pipelineRunId, step: "turkish_news" }).sort({ ts: -1 }).limit(40).lean() as Array<Record<string, any>>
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
          payload: entry.payload ?? null,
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

    const xOAuth1Configured = Boolean(
      env.TWITTER_API_KEY
      && env.TWITTER_API_SECRET
      && env.TWITTER_ACCESS_TOKEN
      && env.TWITTER_ACCESS_TOKEN_SECRET,
    );
    const xPostConfigured = Boolean(env.TWITTER_USER_ACCESS_TOKEN) || xOAuth1Configured;
    addCheck({
      id: "integration.x.post",
      category: "integration",
      status: xPostConfigured ? "ok" : "warn",
      configured: xPostConfigured,
      message: xPostConfigured
        ? "X API v2 posting credentials configured"
        : "X posting credentials missing (OAuth 2.0 user token or OAuth 1.0a credentials)",
      details: {
        postHandle: env.TWITTER_POST_HANDLE || null,
        authMode: env.TWITTER_USER_ACCESS_TOKEN ? "oauth2_user_token" : xOAuth1Configured ? "oauth1a" : "none",
      },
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

  return router;
}
