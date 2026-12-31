import { env } from "../../config/env.js";
import { newsletterService } from "../newsletter/index.js";
import { schedulerStatus } from "../scheduler.js";
import { getRuntimeSecretsReadiness } from "../runtimeAdmin.js";
import { getEventOutboxDispatcher } from "../eventing/outbox.js";
import {
  ExternalHealthProbeCoordinator,
  externalProbeErrorCode,
  externalProbeSkippedChecks,
  runExternalHealthProbes,
  type ExternalHealthProbeConfig,
  type OperationalHealthCheck,
  type OperationalHealthStatus,
} from "./externalProbes.js";
import type { DatabasePingSnapshot, HealthReadinessPort } from "./ports.js";

type HealthStatus = OperationalHealthStatus;

function externalHealthProbeConfig(): ExternalHealthProbeConfig {
  return {
    llmProvider: env.LLM_PROVIDER,
    userAgent: env.USER_AGENT,
    openAiApiKey: env.OPENAI_API_KEY,
    xaiApiKey: env.XAI_API_KEY,
    xaiBaseUrl: env.XAI_BASE_URL,
    huggingFaceApiKey: env.HUGGINGFACE_API_KEY,
    localLlmBaseUrl: env.LOCAL_LLM_BASE_URL,
    localLlmApiKey: env.LOCAL_LLM_API_KEY,
    ollamaBaseUrl: env.OLLAMA_BASE_URL,
    twitterBearerToken: env.TWITTER_BEARER_TOKEN,
    twitterPostHandle: env.TWITTER_POST_HANDLE,
  };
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
      errorCode: externalProbeErrorCode(error),
    };
  }
}

export class HealthApplicationService {
  private readonly externalProbeCoordinator: ExternalHealthProbeCoordinator<OperationalHealthCheck[]>;

  constructor(
    private readonly readinessPort: HealthReadinessPort,
    externalProbeCoordinator?: ExternalHealthProbeCoordinator<OperationalHealthCheck[]>,
  ) {
    this.externalProbeCoordinator =
      externalProbeCoordinator ?? new ExternalHealthProbeCoordinator<OperationalHealthCheck[]>(30_000, 10_000);
  }

  async pingDatabase(): Promise<DatabasePingSnapshot> {
    return this.readinessPort.pingDatabase();
  }

  async checkOutboxReadiness(): Promise<boolean> {
    return getEventOutboxDispatcher().checkReadiness();
  }

  async getVerboseHealthReport(options: { probe: boolean; timeoutMs: number }) {
    const startedAt = Date.now();
    const { probe, timeoutMs } = options;
    let externalProbeSource: "disabled" | "fresh" | "shared" | "cache" | "rate_limited" = "disabled";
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

    const dbHealth = await timedProbe(() => this.readinessPort.getDatabaseStats());
    addCheck({
      id: "database.mongodb",
      category: "storage",
      status: dbHealth.ok ? "ok" : "fail",
      latencyMs: dbHealth.latencyMs,
      configured: true,
      message: dbHealth.ok ? `MongoDB ${dbHealth.data?.topology || "transactional"} writable endpoint reachable` : "Database probe failed",
      details: dbHealth.ok ? dbHealth.data : { errorCode: dbHealth.errorCode },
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
        : { errorCode: runtimeSecrets.errorCode },
    });

    const outboxDispatcher = getEventOutboxDispatcher().getStatus();
    const outboxDisabled = !env.EVENT_OUTBOX_ENABLED || !env.EVENT_OUTBOX_DISPATCHER_ENABLED;
    const outboxReady = !outboxDisabled && outboxDispatcher.started && outboxDispatcher.connected;
    addCheck({
      id: "eventing.outbox_dispatcher",
      category: "eventing",
      status: outboxDisabled
        ? (env.NODE_ENV === "production" ? "fail" : "warn")
        : outboxReady ? "ok" : (env.NODE_ENV === "production" ? "fail" : "warn"),
      configured: !outboxDisabled,
      message: outboxDisabled
        ? env.NODE_ENV === "production"
          ? "Outbox dispatcher is disabled in production"
          : "Outbox dispatcher is disabled for local or development work"
        : outboxReady ? "Outbox dispatcher connected" : "Outbox dispatcher has not connected to its broker",
      details: {
        environment: env.NODE_ENV,
        eventOutboxEnabled: env.EVENT_OUTBOX_ENABLED,
        dispatcherEnabled: env.EVENT_OUTBOX_DISPATCHER_ENABLED,
        started: outboxDispatcher.started,
        connected: outboxDispatcher.connected,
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
      details: {
        running: scheduler.running,
        timezone: scheduler.timezone,
        jobCount: Array.isArray(scheduler.jobs) ? scheduler.jobs.length : 0,
      },
    });

    const newsletterHealth = await timedProbe(async () => ({
      store: "mongodb",
      ...(await this.readinessPort.getNewsletterStoreStats()),
    }));
    addCheck({
      id: "storage.newsletter_store",
      category: "storage",
      status: newsletterHealth.ok ? "ok" : "fail",
      latencyMs: newsletterHealth.latencyMs,
      configured: true,
      message: newsletterHealth.ok ? "Newsletter aggregate store reachable (MongoDB)" : "Newsletter store unavailable",
      details: newsletterHealth.ok ? newsletterHealth.data : { errorCode: newsletterHealth.errorCode },
    });

    const sourceDistribution = await timedProbe(async () => {
      const sources = await this.readinessPort.listSourcesOverview();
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
      details: sourceDistribution.ok ? sourceDistribution.data : { errorCode: sourceDistribution.errorCode },
    });

    const latestRun = await timedProbe(() => this.readinessPort.findLatestPipelineRun());
    addCheck({
      id: "pipeline.latest_run",
      category: "pipeline",
      status: latestRun.ok ? "ok" : "warn",
      configured: true,
      latencyMs: latestRun.latencyMs,
      message: latestRun.ok ? "Latest pipeline run resolved" : "Could not load latest pipeline run",
      details: latestRun.ok
        ? {
          hasRun: Boolean(latestRun.data),
          status: latestRun.data?.status ?? null,
          startedAt: latestRun.data?.startedAt ?? null,
          finishedAt: latestRun.data?.finishedAt ?? null,
        }
        : { errorCode: latestRun.errorCode },
    });

    const scraperSanity = await timedProbe(async () => {
      const scrapeSources = await this.readinessPort.listEnabledScrapeSources();
      if (!scrapeSources.length) {
        return {
          enabledScrapeSources: 0,
          successfulSources: 0,
          blockedSourceCount: 0,
          errorSourceCount: 0,
        };
      }

      const sourceIds = scrapeSources.map((source) => source._id);
      const logs = await this.readinessPort.listRecentIngestionLogs(sourceIds, 800);

      const successfulSourceIds = new Set<string>();
      const blockedSourceIds = new Set<string>();
      const errorSourceIds = new Set<string>();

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
      }

      return {
        enabledScrapeSources: scrapeSources.length,
        successfulSources: successfulSourceIds.size,
        blockedSourceCount: blockedSourceIds.size,
        errorSourceCount: errorSourceIds.size,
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
        details: { errorCode: scraperSanity.errorCode },
      });
    } else {
      const data = scraperSanity.data!;
      const hasIssues = data.blockedSourceCount > 0 || data.errorSourceCount > 0;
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
          enVariantStatus: null as string | null,
          trVariantStatus: null as string | null,
          trTrace: null as {
            valid: boolean;
            linkedRatio: number;
            missingCitationCount: number;
            orphanCitationCount: number;
          } | null,
          warningCount: 0,
          errorCount: 0,
        };
      }

      const collection = (doc.newsletter?.news_collections || [])[0];
      const variants = Array.isArray(collection?.language_variants) ? collection.language_variants : [];
      const enVariant = variants.find((variant: any) => String(variant?.language || "").toLowerCase() === "en") as any;
      const trVariant = variants.find((variant: any) => String(variant?.language || "").toLowerCase() === "tr") as any;
      const validation = trVariant?.citation_validation || null;

      const pipelineRunId = String((doc as any).pipeline_run_id || "").trim() || null;
      const turkishLogs = pipelineRunId
        ? await this.readinessPort.listRecentTurkishLogs(pipelineRunId, 40)
        : [];
      const warningCount = turkishLogs.filter((entry) => entry.level === "warning").length;
      const errorCount = turkishLogs.filter((entry) => entry.level === "error").length;

      const trTrace = validation
        ? {
          valid: Boolean(validation.valid),
          linkedRatio: Number(validation.linked_ratio ?? 0),
          missingCitationCount: Array.isArray(validation.missing_citations)
            ? validation.missing_citations.length
            : 0,
          orphanCitationCount: Array.isArray(validation.orphan_citations)
            ? validation.orphan_citations.length
            : 0,
        }
        : null;

      return {
        hasDocument: true,
        enVariantStatus: enVariant ? String(enVariant.post_status || "draft") : null,
        trVariantStatus: trVariant ? String(trVariant.post_status || "draft") : null,
        trTrace,
        warningCount,
        errorCount,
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
        details: { errorCode: converterSanity.errorCode },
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

    const externalConfig = externalHealthProbeConfig();
    if (probe) {
      try {
        const coordinated = await this.externalProbeCoordinator.run(
          () => runExternalHealthProbes(externalConfig, timeoutMs),
        );
        externalProbeSource = coordinated.source;
        checks.push(...coordinated.value);
      } catch (error) {
        externalProbeSource = "rate_limited";
        addCheck({
          id: "external.probe_suite",
          category: "integration",
          status: "warn",
          configured: true,
          message: "External probe suite was not executed",
          details: { errorCode: externalProbeErrorCode(error) },
        });
      }
    } else {
      checks.push(...externalProbeSkippedChecks(externalConfig));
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
    });

    const providerStatus =
      checks.some((item) => item.status === "fail")
        ? "fail"
        : checks.some((item) => item.status === "warn")
          ? "warn"
          : "ok";

    return {
      status: providerStatus,
      app: "Daily EV News Agent Node (Express)",
      utcTime: new Date().toISOString(),
      probeEnabled: probe,
      externalProbeSource,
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
    };
  }
}
