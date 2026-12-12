import crypto from "node:crypto";
import type { ThematicAssetManifest } from "../thematicAssets/index.js";
import {
  BackgroundCompositingError,
  buildShortCompositingPlan,
  type ShortCompositingInput,
} from "./compositing.js";
import { resolveMediaPipelineSettingsFromEnv, validateMediaPipelineSettings } from "./config.js";
import { parseSafeMediaRunId, type MediaRunStore } from "./store.js";
import {
  buildDialogueScriptTonePrompt,
  validateEditorialToneSettings,
  verifyTonePreservesFacts,
} from "./tone.js";
import type { MediaStageWorker, StageContext } from "./workerPort.js";
import {
  MEDIA_PIPELINE_STAGES,
  type MediaPipelineRun,
  type MediaPipelineSettings,
  type MediaPipelineStageName,
  type MediaStageResult,
  feature,
} from "./types.js";

export interface StartMediaRunInput {
  trigger: MediaPipelineRun["trigger"];
  seed?: string;
  idempotencyKey?: string;
  settings?: MediaPipelineSettings;
  /** Publish is hard-disabled in this increment (DEN-100 / HITL). */
  publishEnabled?: false;
  workDir: string;
  compositing?: ShortCompositingInput;
  factCheckSources?: string[];
}

function emptyStage(name: MediaPipelineStageName): MediaStageResult {
  return { name, status: "pending", startedAt: null, finishedAt: null, durationMs: null };
}

function fingerprint(settings: MediaPipelineSettings): string {
  return crypto.createHash("sha256").update(JSON.stringify(settings)).digest("hex").slice(0, 16);
}

export class MediaPipelineService {
  private readonly store: MediaRunStore;
  private readonly worker: MediaStageWorker;
  constructor(store: MediaRunStore, worker: MediaStageWorker) {
    this.store = store;
    this.worker = worker;
  }

  async start(input: StartMediaRunInput): Promise<MediaPipelineRun> {
    const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
    if (idempotencyKey && this.store.findByIdempotencyKey) {
      const existing = await this.store.findByIdempotencyKey(idempotencyKey);
      if (existing) {
        return existing;
      }
    }
    const settings = input.settings ?? resolveMediaPipelineSettingsFromEnv();
    validateMediaPipelineSettings(settings);
    const run: MediaPipelineRun = {
      id: `mpr_${crypto.randomUUID()}`,
      kind: "media_shorts",
      trigger: input.trigger,
      status: "running",
      publishEnabled: false,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      stages: MEDIA_PIPELINE_STAGES.map(emptyStage),
      outputPath: null,
      configFingerprint: fingerprint(settings),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      seed: input.seed,
    };
    await this.store.put(run);
    try {
      await this.execute(run, settings, input.workDir, input.compositing, input.factCheckSources);
    } catch (error) {
      run.status = "failed";
      run.finishedAt = new Date().toISOString();
      await this.store.put(run);
      throw error;
    }
    return (await this.store.get(run.id))!;
  }

  async get(id: string): Promise<MediaPipelineRun | null> {
    const safeId = parseSafeMediaRunId(id);
    return this.store.get(safeId);
  }

  async list(limit?: number): Promise<MediaPipelineRun[]> {
    return this.store.list(limit);
  }

  private async execute(
    run: MediaPipelineRun,
    settings: MediaPipelineSettings,
    workDir: string,
    compositing?: ShortCompositingInput,
    factCheckSources?: string[],
  ): Promise<void> {
    const previous: Record<string, MediaStageResult> = {};
    const ctx: StageContext = { runId: run.id, workDir, settings, seed: run.seed, previous };

    for (let i = 0; i < MEDIA_PIPELINE_STAGES.length; i += 1) {
      const name = MEDIA_PIPELINE_STAGES[i];
      if (name === "publish") {
        run.stages[i] = {
          name,
          status: "skipped",
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: 0,
          output: { reason: "publish_disabled", dry_run: true },
        };
        run.status = "awaiting_approval";
        run.finishedAt = new Date().toISOString();
        run.outputPath = typeof previous.render_9x16?.output?.output_path === "string"
          ? previous.render_9x16.output.output_path
          : null;
        await this.store.put(run);
        return;
      }

      const startedAt = new Date();
      run.stages[i] = { name, status: "running", startedAt: startedAt.toISOString(), finishedAt: null, durationMs: null };
      await this.store.put(run);
      try {
        if (name === "script_dialogue") {
          const rawTone = settings.domains?.editorial?.screens?.config?.features?.tone;
          const stylePrefix = Boolean(settings.domains?.media?.screens?.voice?.features?.tts_voice?.style_prefix);
          if (rawTone) {
            ctx.tonePrompt = buildDialogueScriptTonePrompt(
              validateEditorialToneSettings(rawTone as Record<string, unknown>),
              { ttsStylePrefix: stylePrefix },
            );
          }
        }
        if (name === "render_9x16" && compositing) {
          const manifestCandidate = compositing.manifest
            ?? (previous.asset_fetch?.output?.manifest as ThematicAssetManifest | undefined);
          if (!manifestCandidate || !Array.isArray(manifestCandidate.assets)) {
            throw new BackgroundCompositingError(
              "missing_theme_asset",
              "render_9x16 requires a thematic asset manifest from asset_fetch or compositing.manifest",
            );
          }
          ctx.compositingPlan = buildShortCompositingPlan({
            settings,
            manifest: manifestCandidate,
            headline: compositing.headline,
            speakerLabel: compositing.speakerLabel,
            sourceLine: compositing.sourceLine,
            segments: compositing.segments,
            customOverlays: compositing.customOverlays,
          });
        }
        const workerOutput = await this.worker.run(name, ctx);
        if (name === "script_dialogue" && Array.isArray(factCheckSources) && factCheckSources.length > 0) {
          const scriptText = extractScriptTextFromWorkerOutput(workerOutput);
          if (scriptText) {
            verifyTonePreservesFacts(factCheckSources, scriptText);
          }
        }
        const output =
          name === "render_9x16" && ctx.compositingPlan
            ? {
                renditions: [ctx.compositingPlan.primaryRendition, ctx.compositingPlan.xRendition],
                credits_text: ctx.compositingPlan.creditsText,
                source_line_with_credits: ctx.compositingPlan.sourceLineWithCredits,
                publish_reply_credits: ctx.compositingPlan.publishReplyCredits,
                ...workerOutput,
              }
            : workerOutput;
        const finishedAt = new Date();
        const result: MediaStageResult = {
          name,
          status: name === "human_approval" ? "blocked" : "success",
          startedAt: startedAt.toISOString(),
          finishedAt: finishedAt.toISOString(),
          durationMs: finishedAt.getTime() - startedAt.getTime(),
          output,
        };
        run.stages[i] = result;
        previous[name] = result;
        if (name === "human_approval") {
          run.status = "awaiting_approval";
          run.finishedAt = finishedAt.toISOString();
          run.outputPath = typeof previous.render_9x16?.output?.output_path === "string"
            ? previous.render_9x16.output.output_path
            : null;
          await this.store.put(run);
          // publish is marked skipped on the next loop
        } else {
          await this.store.put(run);
        }
      } catch (error) {
        const finishedAt = new Date();
        run.stages[i] = {
          name,
          status: "failed",
          startedAt: startedAt.toISOString(),
          finishedAt: finishedAt.toISOString(),
          durationMs: finishedAt.getTime() - startedAt.getTime(),
          error: error instanceof Error ? error.message : String(error),
        };
        run.status = "failed";
        run.finishedAt = finishedAt.toISOString();
        await this.store.put(run);
        return;
      }
    }
  }
}

function extractScriptTextFromWorkerOutput(output: Record<string, unknown>): string {
  if (typeof output.script_text === "string" && output.script_text.trim()) {
    return output.script_text;
  }
  if (Array.isArray(output.turns)) {
    return output.turns
      .map((turn) => (turn && typeof turn === "object" ? String((turn as Record<string, unknown>).text ?? "") : ""))
      .filter(Boolean)
      .join(" ");
  }
  return "";
}
