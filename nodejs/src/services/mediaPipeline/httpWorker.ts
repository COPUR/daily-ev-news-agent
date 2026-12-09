import type { MediaStageWorker, StageContext } from "./workerPort.js";
import type { MediaPipelineStageName } from "./types.js";

/**
 * Runs one media-pipeline stage on the external Python worker (COPUR/den-shorts-worker) over HTTP.
 * Contract: POST {MEDIA_WORKER_URL}/stages/{stage} with { runId, settings, seed } -> 200 { output }.
 * The worker owns its own working directory per runId, so DEN's local workDir is never sent.
 * Publishing is never delegated to the worker.
 */
export interface HttpMediaStageWorkerOptions {
  baseUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 120_000;

export class HttpMediaStageWorker implements MediaStageWorker {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpMediaStageWorkerOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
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
        body: JSON.stringify({ runId: ctx.runId, settings: ctx.settings, seed: ctx.seed }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new Error(`${stage} worker request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const text = await response.text();
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(`${stage} worker produced invalid JSON (status ${response.status})`);
    }
    if (!response.ok) {
      const detail = [payload.error, payload.detail].filter((v) => typeof v === "string" && v.length > 0).join(" ");
      throw new Error(`${stage} worker returned ${response.status}: ${detail.slice(-800)}`);
    }
    return (payload.output && typeof payload.output === "object" ? payload.output : {}) as Record<string, unknown>;
  }
}

/** Twelve-factor wiring: the worker location comes only from MEDIA_WORKER_URL (no default host). */
export function mediaWorkerFromEnv(env: NodeJS.ProcessEnv = process.env): HttpMediaStageWorker {
  const raw = (env.MEDIA_WORKER_URL ?? "").trim();
  if (!raw) {
    throw new Error("MEDIA_WORKER_URL is required (base URL of COPUR/den-shorts-worker)");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("MEDIA_WORKER_URL must be an http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("MEDIA_WORKER_URL must be an http(s) URL");
  }
  const timeout = Number(env.MEDIA_WORKER_TIMEOUT_MS);
  return new HttpMediaStageWorker({
    baseUrl: raw,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
  });
}
