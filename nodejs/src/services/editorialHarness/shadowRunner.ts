import { env } from "../../config/env.js";
import { LlmPolicyViolationError, type LlmGatewayPort, type LlmGatewayProvider } from "../llmGateway/index.js";
import { EDITORIAL_RECOMMENDATION_TASK_ID } from "./contracts.js";
import {
  logEditorialHarnessCircuitOpen,
  logEditorialHarnessSecretFailure,
  logEditorialHarnessShadowFailure,
} from "./observability.js";
import type { EditorialHarnessLedgerPort } from "./ports.js";
import {
  EditorialHarnessSecretError,
  type ScopedSecretLease,
  type ScopedSecretLeaseManager,
} from "./secretStore.js";
import { EditorialHarnessError, EditorialRecommendationService } from "./service.js";

export type EditorialShadowRuntimeConfig = {
  mode: "disabled" | "observe";
  provider: LlmGatewayProvider;
  model?: string;
  timeoutMs: number;
  maxArticles: number;
  circuitFailureThreshold: number;
  circuitCooldownMs: number;
  secretStoreMode?: "disabled" | "openbao" | "memory";
  secretTtlSeconds?: number;
};

export type EditorialShadowArticle = {
  articleId: string;
  title: string;
  summary: string | null;
  fallbackText: string | null;
  url: string;
  topic: string;
  language: string;
};

function normalizeMaxArticles(value: unknown): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.max(1, Math.min(parsed, 7)) : 1;
}

function languageForTask(value: string): "en" | "tr" {
  return String(value || "").trim().toLowerCase() === "tr" ? "tr" : "en";
}

export function editorialShadowRuntimeConfig(): EditorialShadowRuntimeConfig {
  return {
    mode: env.AI_HARNESS_SHADOW_MODE,
    provider: env.AI_HARNESS_PROVIDER,
    model: env.AI_HARNESS_MODEL,
    timeoutMs: env.AI_HARNESS_TIMEOUT_SECONDS * 1_000,
    maxArticles: env.AI_HARNESS_SHADOW_MAX_ARTICLES,
    circuitFailureThreshold: env.AI_HARNESS_CIRCUIT_FAILURE_THRESHOLD,
    circuitCooldownMs: env.AI_HARNESS_CIRCUIT_COOLDOWN_SECONDS * 1_000,
    secretStoreMode: env.AI_HARNESS_SECRET_STORE_MODE,
    secretTtlSeconds: env.AI_HARNESS_SECRET_TTL_SECONDS,
  };
}

type CircuitState = { consecutiveProviderFailures: number; openUntilMs: number };

function normalizeCircuitThreshold(value: unknown): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.max(1, Math.min(parsed, 10)) : 3;
}

function normalizeCircuitCooldown(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(1_000, Math.min(parsed, 3_600_000)) : 300_000;
}

function isProviderFailure(error: unknown): boolean {
  return (
    !(error instanceof EditorialHarnessError) &&
    !(error instanceof LlmPolicyViolationError) &&
    !(error instanceof EditorialHarnessSecretError)
  );
}

export class EditorialShadowRunner {
  private readonly circuits = new Map<string, CircuitState>();

  constructor(
    private readonly gateway: Pick<LlmGatewayPort, "executeTask">,
    private readonly ledger: EditorialHarnessLedgerPort,
    private readonly config: () => EditorialShadowRuntimeConfig = editorialShadowRuntimeConfig,
    private readonly secretManager: ScopedSecretLeaseManager | null = null,
  ) {}

  private async resolveScopedSecret(
    config: EditorialShadowRuntimeConfig,
    pipelineRunId: string,
  ): Promise<{ lease: ScopedSecretLease | null; aborted: boolean }> {
    const mode = config.secretStoreMode ?? "disabled";
    if (mode === "disabled" && !this.secretManager) {
      return { lease: null, aborted: false };
    }
    if (!this.secretManager) {
      logEditorialHarnessSecretFailure({
        pipelineRunId,
        provider: config.provider,
        errorCode: "secret_store_manager_unconfigured",
      });
      return { lease: null, aborted: true };
    }
    try {
      const lease = await this.secretManager.acquireForTask({
        taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
        provider: config.provider,
        correlationId: pipelineRunId,
        ttlSeconds: config.secretTtlSeconds,
      });
      return { lease, aborted: false };
    } catch (error) {
      const errorCode = error instanceof EditorialHarnessSecretError ? error.code : "secret_store_acquire_failed";
      logEditorialHarnessSecretFailure({
        pipelineRunId,
        provider: config.provider,
        errorCode,
      });
      return { lease: null, aborted: true };
    }
  }

  async observe(args: { pipelineRunId: string; articles: EditorialShadowArticle[] }): Promise<void> {
    const config = this.config();
    if (config.mode !== "observe") return;

    const circuitKey = `${config.provider}:${config.model || "default"}`;
    const nowMs = Date.now();
    const existingCircuit = this.circuits.get(circuitKey);
    if (existingCircuit && existingCircuit.openUntilMs > nowMs) {
      logEditorialHarnessCircuitOpen({
        pipelineRunId: args.pipelineRunId,
        provider: config.provider,
        cooldownUntil: new Date(existingCircuit.openUntilMs).toISOString(),
      });
      return;
    }

    const { lease, aborted } = await this.resolveScopedSecret(config, args.pipelineRunId);
    if (aborted) return;

    const articles = args.articles.slice(0, normalizeMaxArticles(config.maxArticles));
    for (const article of articles) {
      try {
        const service = new EditorialRecommendationService(this.gateway, {
          provider: config.provider,
          model: config.model,
          apiKey: lease?.secretValue,
          secretLease: lease ?? undefined,
          timeoutMs: config.timeoutMs,
        }, this.ledger);
        await service.recommend({
          articleId: article.articleId,
          pipelineRunId: args.pipelineRunId,
          correlationId: args.pipelineRunId,
          title: article.title,
          summary: article.summary || article.fallbackText,
          url: article.url,
          topic: article.topic,
          language: languageForTask(article.language),
        });
        this.circuits.delete(circuitKey);
      } catch (error) {
        // The recommendation service has already recorded a redacted outcome
        // whenever the ledger is available. Never expose source text in logs.
        logEditorialHarnessShadowFailure({
          pipelineRunId: args.pipelineRunId,
          articleId: article.articleId,
          errorType: error instanceof Error ? error.name : "unknown",
        });
        if (!isProviderFailure(error)) continue;

        const previous = this.circuits.get(circuitKey) ?? { consecutiveProviderFailures: 0, openUntilMs: 0 };
        const consecutiveProviderFailures = previous.consecutiveProviderFailures + 1;
        const threshold = normalizeCircuitThreshold(config.circuitFailureThreshold);
        const openUntilMs = consecutiveProviderFailures >= threshold
          ? Date.now() + normalizeCircuitCooldown(config.circuitCooldownMs)
          : 0;
        this.circuits.set(circuitKey, { consecutiveProviderFailures, openUntilMs });
        if (openUntilMs) {
          logEditorialHarnessCircuitOpen({
            pipelineRunId: args.pipelineRunId,
            provider: config.provider,
            cooldownUntil: new Date(openUntilMs).toISOString(),
          });
          return;
        }
      }
    }
  }
}
