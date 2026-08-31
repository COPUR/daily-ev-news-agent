import axios from "axios";
import { env } from "../../config/env.js";
import { RunStatus } from "../../domain/persistence.js";
import { evaluatePipelinePreflight, type PipelinePreflightResult } from "../../services/pipelinePreflight.js";
import { getEventOutboxDispatcher } from "../../services/eventing/outbox.js";
import { schedulerStatus } from "../../services/scheduler.js";
import { formatError } from "../../utils/errors.js";
import { pingDatabase } from "../mongodb/connection.js";
import { EventOutboxModel, PipelineRunModel, SourceModel } from "../mongodb/models.js";

function providerConfiguration() {
  const provider = env.LLM_PROVIDER;
  if (provider === "local") return { configured: Boolean(env.LOCAL_LLM_BASE_URL), model: env.LOCAL_LLM_MODEL };
  if (provider === "ollama") return { configured: Boolean(env.OLLAMA_BASE_URL), model: env.OLLAMA_MODEL };
  if (provider === "openai") return { configured: Boolean(env.OPENAI_API_KEY), model: env.OPENAI_MODEL };
  if (provider === "huggingface") return { configured: Boolean(env.HUGGINGFACE_API_KEY), model: env.HUGGINGFACE_MODEL_ID };
  if (provider === "xai") return { configured: Boolean(env.XAI_API_KEY), model: env.XAI_MODEL };
  return { configured: true, model: "deterministic" };
}

async function probeActiveLlm(): Promise<{ reachable: boolean | null; detail: string }> {
  const provider = env.LLM_PROVIDER;
  const configuration = providerConfiguration();
  if (provider === "none") return { reachable: null, detail: "Deterministic fallback only." };
  if (!configuration.configured) return { reachable: false, detail: `${provider} configuration is incomplete.` };
  if (provider !== "ollama" && provider !== "local") {
    return { reachable: null, detail: `${provider}/${configuration.model} is configured; external billable probe skipped.` };
  }

  try {
    const local = provider === "local";
    const configuredModel = local ? env.LOCAL_LLM_MODEL : env.OLLAMA_MODEL;
    const baseUrl = (local ? env.LOCAL_LLM_BASE_URL : env.OLLAMA_BASE_URL).replace(/\/$/, "").replace(/\/v1$/, "");
    const response = await axios.get(local ? `${baseUrl}/v1/models` : `${baseUrl}/api/tags`, { timeout: 3_000 });
    const records = local ? response.data?.data : response.data?.models;
    const models = Array.isArray(records)
      ? records.map((item: Record<string, unknown>) => String(item.id || item.name || item.model || ""))
      : [];
    const modelAvailable = models.some((name: string) => name === configuredModel || name.startsWith(`${configuredModel}:`));
    return {
      reachable: modelAvailable,
      detail: modelAvailable
        ? `${configuredModel} is reachable on the local model server.`
        : `Local model server is reachable but ${configuredModel} is not listed.`,
    };
  } catch (error) {
    return { reachable: false, detail: `Local model probe failed: ${formatError(error)}` };
  }
}

export async function inspectPipelinePreflight(): Promise<PipelinePreflightResult> {
  const [databaseResult, sourceResult, activeRunResult, outboxDeliveryFailureCount, llm] = await Promise.all([
    pingDatabase()
      .then((database) => ({ reachable: true, writablePrimary: database.writablePrimary, topology: database.topology }))
      .catch((error) => ({ reachable: false, writablePrimary: false, topology: "unknown", detail: `MongoDB probe failed: ${formatError(error)}` })),
    SourceModel.countDocuments({ enabled: true }).catch(() => -1),
    PipelineRunModel.find({ status: RunStatus.running })
      .sort({ startedAt: 1, _id: 1 })
      .limit(5)
      .select({ _id: 1, trigger: 1, startedAt: 1 })
      .lean()
      .then((runs) => runs.map((run) => ({
        runId: String(run._id),
        trigger: String(run.trigger || "unknown"),
        startedAt: run.startedAt instanceof Date ? run.startedAt.toISOString() : String(run.startedAt || "unknown"),
      })))
      .catch(() => null),
    EventOutboxModel.countDocuments({ status: { $in: ["failed", "dead"] } }).catch(() => -1),
    probeActiveLlm(),
  ]);

  const outbox = getEventOutboxDispatcher().getStatus();
  const scheduler = schedulerStatus();
  const provider = providerConfiguration();

  return evaluatePipelinePreflight({
    checkedAt: new Date().toISOString(),
    database: databaseResult,
    enabledSourceCount: sourceResult,
    activeRuns: activeRunResult,
    runtime: {
      schedulerRunning: scheduler.running,
      outboxEnabled: env.EVENT_OUTBOX_ENABLED,
      outboxDispatcherEnabled: env.EVENT_OUTBOX_DISPATCHER_ENABLED,
      outboxDispatcherStarted: outbox.started,
      outboxBrokerConnected: outbox.connected,
      outboxDeliveryFailureCount,
      llmProvider: env.LLM_PROVIDER,
      llmModel: provider.model,
      llmConfigured: provider.configured,
      llmReachable: llm.reachable,
      llmDetail: llm.detail,
    },
  });
}
