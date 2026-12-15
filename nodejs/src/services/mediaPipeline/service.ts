import crypto from "node:crypto";
import type { ThematicAssetManifest } from "../thematicAssets/index.js";
import {
  buildAudioQaPlan,
  evaluateFinalAudioQa,
  resolveSentenceEdgeClips,
  type AudioQaPlan,
  type EdgeClipEvent,
  type FinalAudioQaReport,
} from "./audioQa.js";
import {
  BackgroundCompositingError,
  buildShortCompositingPlan,
  type ShortCompositingInput,
} from "./compositing.js";
import { resolveMediaPipelineSettingsFromEnv, validateMediaPipelineSettings } from "./config.js";
import {
  DialogueScriptError,
  buildTwoSpeakerDialoguePrompt,
  fitDialogueTimelineDuration,
  validateEditorialDialogueSettings,
  validateTwoSpeakerDialogueTurns,
  type EditorialDialogueSettings,
} from "./dialogue.js";
import { parseSafeMediaRunId, type MediaRunStore } from "./store.js";
import {
  buildDialogueScriptTonePrompt,
  validateEditorialToneSettings,
  verifyTonePreservesFacts,
} from "./tone.js";
import type { MediaStageWorker, StageContext } from "./workerPort.js";
import {
  DEFAULT_ECAPA_MIN_COSINE,
  buildTtsCloneRequestPlan,
  evaluateTtsSimilarityAndLogs,
  sanitizeTtsOutputRecord,
  type TtsSimilarityEvaluation,
} from "./voiceFidelity.js";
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
  dialogueSources?: string[];
  ttsVoices?: string[];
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
      await this.execute(
        run,
        settings,
        input.workDir,
        input.compositing,
        input.factCheckSources,
        input.dialogueSources,
        input.ttsVoices,
      );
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
    dialogueSources?: string[],
    ttsVoices?: string[],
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
        let validatedDialogue: EditorialDialogueSettings | null = null;
        if (name === "script_dialogue") {
          const rawTone = settings.domains?.editorial?.screens?.config?.features?.tone;
          const stylePrefix = Boolean(settings.domains?.media?.screens?.voice?.features?.tts_voice?.style_prefix);
          if (rawTone) {
            ctx.tonePrompt = buildDialogueScriptTonePrompt(
              validateEditorialToneSettings(rawTone as Record<string, unknown>),
              { ttsStylePrefix: stylePrefix },
            );
          }
          const rawDialogue = settings.domains?.editorial?.screens?.story_pipeline?.features?.dialogue;
          if (rawDialogue) {
            validatedDialogue = validateEditorialDialogueSettings(rawDialogue as Record<string, unknown>);
            if (validatedDialogue.enabled) {
              if (dialogueSources !== undefined) {
                const cleanSources = dialogueSources.map((s) => String(s ?? "").trim()).filter(Boolean);
                if (cleanSources.length < 2) {
                  throw new DialogueScriptError("insufficient_sources", "Dialogue script requires at least 2 sources");
                }
              }
              ctx.dialoguePrompt = buildTwoSpeakerDialoguePrompt(validatedDialogue, ctx.tonePrompt);
            }
          }
        }
        if (name === "tts_two_speaker") {
          const rawTtsVoice = settings.domains?.media?.screens?.voice?.features?.tts_voice as
            | Record<string, unknown>
            | undefined;
          if (rawTtsVoice?.mode === "clone") {
            ctx.ttsClonePlan = buildTtsCloneRequestPlan(rawTtsVoice, ttsVoices);
          }
        }
        if (name === "audio_qa") {
          ctx.audioQaPlan = buildAudioQaPlan(settings);
          const ttsTurns = previous.tts_two_speaker?.output?.turns;
          if (
            Array.isArray(ttsTurns)
            && ttsTurns.length >= 2
            && ttsTurns.every(
              (turn) =>
                turn
                && typeof turn === "object"
                && (typeof (turn as Record<string, unknown>).durationS === "number"
                  || typeof (turn as Record<string, unknown>).duration_s === "number"),
            )
          ) {
            const vp = settings.domains?.media?.screens?.config?.features?.video_profile;
            const audioQa = settings.domains?.media?.screens?.config?.features?.audio_qa;
            const rawDialogue = settings.domains?.editorial?.screens?.story_pipeline?.features?.dialogue;
            const dialogueCfg = rawDialogue
              ? validateEditorialDialogueSettings(rawDialogue as Record<string, unknown>)
              : null;
            ctx.timelineFit = fitDialogueTimelineDuration(ttsTurns as Record<string, unknown>[], {
              hardCapS: typeof vp?.hard_cap_s === "number" ? vp.hard_cap_s : 45,
              minGapMs: dialogueCfg?.min_turn_gap_ms ?? 160,
              maxAtempo: typeof audioQa?.max_atempo === "number" ? audioQa.max_atempo : 1.03,
              dropOptionalPairsToFit: dialogueCfg?.drop_optional_pairs_to_fit ?? true,
            });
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
        const isStructuredDialogueTurn = (item: unknown): boolean =>
          Boolean(item && typeof item === "object" && ("optional" in item || "theme" in item || "head" in item));
        if (
          name === "script_dialogue"
          && validatedDialogue?.enabled !== false
          && Array.isArray(workerOutput.turns)
          && (dialogueSources !== undefined || workerOutput.turns.some(isStructuredDialogueTurn))
        ) {
          const rawForbidden = settings.domains?.editorial?.screens?.config?.features?.anonymity?.forbidden_terms;
          const forbiddenTerms = Array.isArray(rawForbidden) ? rawForbidden.map((t) => String(t ?? "")) : [];
          validateTwoSpeakerDialogueTurns(workerOutput.turns as Record<string, unknown>[], {
            sources: dialogueSources,
            maxTurns: validatedDialogue?.max_turns,
            maxQuestionWords: validatedDialogue?.max_question_words,
            forbiddenTerms,
            roles: validatedDialogue?.roles,
          });
        }
        if (name === "script_dialogue" && Array.isArray(factCheckSources) && factCheckSources.length > 0) {
          const scriptText = extractScriptTextFromWorkerOutput(workerOutput);
          if (scriptText) {
            verifyTonePreservesFacts(factCheckSources, scriptText);
          }
        }
        let ttsEvaluation: TtsSimilarityEvaluation | null = null;
        if (name === "tts_two_speaker" && ctx.ttsClonePlan) {
          const minEcapaByVoice = Object.fromEntries(
            ctx.ttsClonePlan.voices.map((v) => [v.speaker_id, v.ecapa_min_cosine]),
          );
          ttsEvaluation = evaluateTtsSimilarityAndLogs(workerOutput, {
            requestedVoices: ctx.ttsClonePlan.voices.map((v) => v.speaker_id),
            minEcapaCosine: DEFAULT_ECAPA_MIN_COSINE,
            minEcapaByVoice,
          });
        }
        let audioQaReport: {
          clip_events: EdgeClipEvent[];
          clip_check: FinalAudioQaReport["clipCheck"];
          loudness: FinalAudioQaReport["loudness"];
          stt_missing_words: string[];
          passed: true;
        } | null = null;
        const scriptedTextForQa =
          extractScriptTextFromWorkerOutput(previous.script_dialogue?.output ?? {})
          || extractScriptTextFromWorkerOutput(previous.tts_two_speaker?.output ?? {});
        if (name === "audio_qa" && ctx.audioQaPlan) {
          const clipEvents: EdgeClipEvent[] = [];
          if (Array.isArray(workerOutput.raw_sentences) && workerOutput.raw_sentences.length > 0) {
            const resolved = await resolveSentenceEdgeClips(workerOutput.raw_sentences as never, {
              edgeClipRelDb: ctx.audioQaPlan.edgeClipRelDb,
              maxResynthRetries: ctx.audioQaPlan.maxResynthRetries,
            });
            clipEvents.push(...resolved.clipEvents);
          }
          const hasFinalMetrics = Boolean(
            workerOutput.dialogue_timeline || workerOutput.placed_sentences || workerOutput.loudness || workerOutput.stt_transcript,
          );
          if (hasFinalMetrics) {
            const evaluated = evaluateFinalAudioQa(workerOutput, {
              scriptedText: scriptedTextForQa,
              placedEdgeRelDb: ctx.audioQaPlan.placedEdgeRelDb,
              targetLufs: ctx.audioQaPlan.targetLufs,
              truePeakLimitDbtp: ctx.audioQaPlan.truePeakLimitDbtp,
            });
            audioQaReport = {
              clip_events: clipEvents,
              clip_check: evaluated.clipCheck,
              loudness: evaluated.loudness,
              stt_missing_words: evaluated.missingWords,
              passed: true,
            };
          }
        }
        if (
          name === "render_9x16"
          && workerOutput.final_mp4_audio_qa
          && typeof workerOutput.final_mp4_audio_qa === "object"
          && !Array.isArray(workerOutput.final_mp4_audio_qa)
        ) {
          const qaPlan: AudioQaPlan = buildAudioQaPlan(settings);
          evaluateFinalAudioQa(workerOutput.final_mp4_audio_qa as Record<string, unknown>, {
            scriptedText: scriptedTextForQa,
            placedEdgeRelDb: qaPlan.placedEdgeRelDb,
            targetLufs: qaPlan.targetLufs,
            truePeakLimitDbtp: qaPlan.truePeakLimitDbtp,
          });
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
            : name === "tts_two_speaker" && ttsEvaluation
              ? {
                  ...sanitizeTtsOutputRecord(workerOutput),
                  tts_calls: ttsEvaluation.sanitizedCalls,
                  sanitized_tts_calls: ttsEvaluation.sanitizedCalls,
                  evaluated_voice_metrics: ttsEvaluation.voiceMetrics,
                }
              : name === "audio_qa" && (ctx.timelineFit || audioQaReport)
                ? {
                    ...(ctx.timelineFit ? { timeline_fit: ctx.timelineFit } : {}),
                    ...(audioQaReport ? { audio_qa_report: audioQaReport } : {}),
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
