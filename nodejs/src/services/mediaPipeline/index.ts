import path from "node:path";
import { resolveMediaPipelineWorkRoot } from "../../config/env.js";
import { FileMediaRunStore } from "../../infrastructure/mediaPipeline/fileRunStore.js";
import { mediaWorkerFromEnv } from "../../infrastructure/mediaPipeline/httpWorker.js";
import { MediaPipelineService } from "./service.js";
import type { MediaStageWorker } from "./workerPort.js";

const envWorker: MediaStageWorker = {
  run: (stage, ctx) => mediaWorkerFromEnv().run(stage, ctx),
};

export function createDefaultMediaPipelineService(workRoot?: string): MediaPipelineService {
  const root = workRoot || resolveMediaPipelineWorkRoot();
  return new MediaPipelineService(new FileMediaRunStore(path.join(root, "runs")), envWorker);
}

export { MediaPipelineService } from "./service.js";
export { InvalidMediaRunIdError, parseSafeMediaRunId, type MediaRunStore } from "./store.js";
export { defaultMediaSettings } from "./defaultSettings.js";
export {
  BackgroundCompositingError,
  DEFAULT_SHORTS_SAFE_ZONE,
  assertOverlayBoxesInsideSafeZone,
  buildShortCompositingPlan,
  computeSafeZoneRect,
  scaleSafeZoneInsets,
  selectThemeBackground,
  type BackgroundCompositingErrorCode,
  type BackgroundMotionEffect,
  type BoundingBox,
  type BuildShortCompositingInput,
  type CompositingOverlay,
  type CompositingOverlayKind,
  type CompositingSegmentPlan,
  type KenBurnsParams,
  type RenditionSpec,
  type SafeZoneRect,
  type SelectedThemeBackground,
  type ShortCompositingInput,
  type ShortCompositingPlan,
  type StoryCompositingSegmentInput,
} from "./compositing.js";
export {
  MediaPipelineConfigError,
  resolveMediaPipelineSettingsFromEnv,
  validateMediaPipelineSettings,
  type BackgroundPreferMode,
  type SafeZoneInsets,
  type TtsVoiceMode,
  type VideoProfileName,
} from "./config.js";
export {
  EMOTIONS_AVAILABLE,
  EditorialToneError,
  buildDialogueScriptTonePrompt,
  extractFactTokens,
  parseSelectedEmotions,
  validateEditorialToneSettings,
  verifyTonePreservesFacts,
  type EditorialToneErrorCode,
  type EditorialToneSettings,
  type ToneEmotion,
} from "./tone.js";
export {
  FIVE_N1K_DIMENSIONS,
  DialogueScriptError,
  buildTwoSpeakerDialoguePrompt,
  countWords,
  fitDialogueTimelineDuration,
  validateEditorialDialogueSettings,
  validateTwoSpeakerDialogueTurns,
  type DialogueRole,
  type DialogueScriptErrorCode,
  type DialogueTurn,
  type EditorialDialogueRoles,
  type EditorialDialogueSettings,
  type FitTimelineOptions,
  type FiveN1KDimension,
  type TimelineFitPlan,
  type ValidateDialogueTurnsOptions,
  type VoiceRoleTarget,
} from "./dialogue.js";
export * from "./types.js";
export {
  DEFAULT_CLONE_CFG,
  DEFAULT_CLONE_STEPS,
  DEFAULT_ECAPA_MIN_COSINE,
  VoiceFidelityError,
  assertVoiceCloneConsent,
  buildTtsCloneRequestPlan,
  evaluateTtsSimilarityAndLogs,
  formatRedactedTtsCallLogEntry,
  sanitizeTtsOutputRecord,
  validateUltimateVoiceProfile,
  type EvaluatedVoiceMetric,
  type TtsCloneRequestPlan,
  type TtsSimilarityEvaluation,
  type UltimateVoiceProfile,
  type VoiceConsentRecord,
  type VoiceFidelityErrorCode,
} from "./voiceFidelity.js";
export {
  AudioQaError,
  DEFAULT_AUDIO_QA_SETTINGS,
  DEFAULT_LOUDNESS_TOLERANCE_LUFS,
  DEFAULT_TARGET_LUFS,
  DEFAULT_TRUE_PEAK_DBTP,
  buildAudioQaPlan,
  evaluateFinalAudioQa,
  resolveSentenceEdgeClips,
  validateAudioQaSettings,
  type AudioQaErrorCode,
  type AudioQaPlan,
  type EdgeClipEvent,
  type FinalAudioQaReport,
  type PlacedSentenceCheckResult,
  type RawSentenceSample,
  type ResolveEdgeClipsResult,
  type VadTrimConfig,
  type ValidatedAudioQaSettings,
} from "./audioQa.js";
export type { MediaStageWorker, StageContext } from "./workerPort.js";
