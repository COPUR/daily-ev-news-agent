import { loadMediaPipelineConfig } from "../../config/env.js";
import type { MediaPipelineStageName } from "../../services/mediaPipeline/types.js";
import type { MediaStageWorker, StageContext } from "../../services/mediaPipeline/workerPort.js";
import { redactSensitive } from "../../utils/redact.js";

/**
 * Runs one media-pipeline stage on the external Python worker (COPUR/den-shorts-worker) over HTTP.
 * Contract: POST {MEDIA_WORKER_URL}/stages/{stage} with { runId, settings, seed } -> 200 { output }.
 * The worker owns its own working directory per runId, so DEN's local workDir is never sent.
 * Publishing is never delegated to the worker.
 */
export interface HttpMediaStageWorkerOptions {
  baseUrl: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export class HttpMediaStageWorker implements MediaStageWorker {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpMediaStageWorkerOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async run(stage: MediaPipelineStageName, ctx: StageContext): Promise<Record<string, unknown>> {
    if (stage === "publish") {
      throw new Error("publish is disabled and is never delegated to the media worker");
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/stages/${encodeURIComponent(stage)}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          runId: ctx.runId,
          settings: ctx.settings,
          seed: ctx.seed,
          ...(ctx.compositingPlan ? { compositingPlan: ctx.compositingPlan } : {}),
          ...(ctx.tonePrompt ? { tonePrompt: ctx.tonePrompt } : {}),
          ...(ctx.dialoguePrompt ? { dialoguePrompt: ctx.dialoguePrompt } : {}),
          ...(ctx.timelineFit ? { timelineFit: ctx.timelineFit } : {}),
          ...(ctx.ttsClonePlan ? { ttsClonePlan: ctx.ttsClonePlan } : {}),
          ...(ctx.audioQaPlan ? { audioQaPlan: ctx.audioQaPlan } : {}),
        }),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const safeMsg = String(redactSensitive(error instanceof Error ? error.message : String(error)));
      throw new Error(`${stage} worker request failed: ${safeMsg}`);
    }

    const declaredLength = Number(response.headers?.get?.("content-length") || 0);
    if (Number.isFinite(declaredLength) && declaredLength > this.maxResponseBytes) {
      throw new Error(`${stage} worker response exceeds ${this.maxResponseBytes} byte limit`);
    }

    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > this.maxResponseBytes) {
      throw new Error(`${stage} worker response exceeds ${this.maxResponseBytes} byte limit`);
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(`${stage} worker produced invalid JSON (status ${response.status})`);
    }
    if (!response.ok) {
      const detail = [payload.error, payload.detail]
        .filter((v): v is string => typeof v === "string" && v.length > 0)
        .map((v) => String(redactSensitive(v)))
        .join(" ");
      throw new Error(`${stage} worker returned ${response.status}: ${detail.slice(-800)}`);
    }
    return (payload.output && typeof payload.output === "object" ? payload.output : {}) as Record<string, unknown>;
  }
}

/** Twelve-factor wiring: the worker location comes only from src/config/env.ts (MEDIA_WORKER_URL, no default host). */
export function mediaWorkerFromEnv(source: Record<string, string | undefined> = process.env): HttpMediaStageWorker {
  const config = loadMediaPipelineConfig(source);
  return new HttpMediaStageWorker({ baseUrl: config.workerUrl, timeoutMs: config.workerTimeoutMs });
}
