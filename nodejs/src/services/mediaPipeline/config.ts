import path from "node:path";
import { defaultMediaSettings } from "./defaultSettings.js";
import { DialogueScriptError, validateEditorialDialogueSettings } from "./dialogue.js";
import {
  EMOTIONS_AVAILABLE,
  EditorialToneError,
  parseSelectedEmotions,
  validateEditorialToneSettings,
} from "./tone.js";
import {
  DEFAULT_CLONE_CFG,
  DEFAULT_CLONE_STEPS,
  DEFAULT_ECAPA_MIN_COSINE,
  VoiceFidelityError,
  validateUltimateVoiceProfile,
  type UltimateVoiceProfile,
} from "./voiceFidelity.js";
import {
  AudioQaError,
  DEFAULT_AUDIO_QA_SETTINGS,
  validateAudioQaSettings,
} from "./audioQa.js";
import type { MediaPipelineSettings } from "./types.js";

export type TtsVoiceMode = "default" | "clone";
export type BackgroundPreferMode = "video" | "photo";
export type VideoProfileName = "shorts_9x16" | "x_portrait_720x1280" | "landscape_16x9";

export interface SafeZoneInsets {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const VIDEO_PROFILES: Record<VideoProfileName, { width: number; height: number; fps: number }> = {
  shorts_9x16: { width: 1080, height: 1920, fps: 30 },
  x_portrait_720x1280: { width: 720, height: 1280, fps: 30 },
  landscape_16x9: { width: 1280, height: 720, fps: 25 },
};

const BOUNDS = {
  minSeconds: { min: 5, max: 120, integer: true },
  maxSeconds: { min: 10, max: 180, integer: true },
  hardCapSeconds: { min: 10, max: 180, integer: true },
  targetLufs: { min: -24, max: -9, integer: false },
  truePeakDbtp: { min: -6, max: -0.5, integer: false },
  darken: { min: 0, max: 0.95, integer: false },
  kenBurnsZoom: { min: 1.0, max: 1.5, integer: false },
  safeZoneInset: { min: 0, max: 960, integer: true },
  toneIntensity: { min: 0, max: 1, integer: false },
  dialogueMaxTurns: { min: 2, max: 20, integer: true },
  dialogueMaxQuestionWords: { min: 3, max: 15, integer: true },
  dialogueMinTurnGapMs: { min: 160, max: 2000, integer: true },
  ttsCfg: { min: 1, max: 5, integer: false },
  ttsSteps: { min: 4, max: 64, integer: true },
  ttsEcapaMinCosine: { min: 0, max: 1, integer: false },
  audioQaPadMs: { min: 0, max: 1000, integer: true },
  audioQaFadeMs: { min: 5, max: 100, integer: true },
  audioQaCrossfadeMs: { min: 10, max: 200, integer: true },
  audioQaGapMs: { min: 60, max: 2000, integer: true },
  audioQaClipDb: { min: -60, max: -6, integer: false },
  audioQaRetries: { min: 0, max: 5, integer: true },
  audioQaMaxAtempo: { min: 1.0, max: 1.03, integer: false },
} as const;

export class MediaPipelineConfigError extends Error {
  readonly statusCode = 400;
  readonly code = "invalid_media_pipeline_config";

  constructor(message: string) {
    super(message);
    this.name = "MediaPipelineConfigError";
  }
}

function firstNonEmptyEnv(...candidates: Array<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate.trim() !== "") {
      return candidate;
    }
  }
  return undefined;
}

function parseBool(raw: string | undefined, fallback: boolean, key: string): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  throw new MediaPipelineConfigError(`${key} must be a boolean`);
}

function assertBoundedNumber(
  value: unknown,
  spec: { min: number; max: number; integer: boolean },
  key: string,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new MediaPipelineConfigError(`${key} must be a finite number between ${spec.min} and ${spec.max}`);
  }
  if (spec.integer && !Number.isInteger(value)) {
    throw new MediaPipelineConfigError(`${key} must be an integer between ${spec.min} and ${spec.max}`);
  }
  if (value < spec.min || value > spec.max) {
    throw new MediaPipelineConfigError(`${key} must be between ${spec.min} and ${spec.max}`);
  }
  return value;
}

function parseEnvBoundedNumber(
  raw: string | undefined,
  fallback: number,
  spec: { min: number; max: number; integer: boolean },
  key: string,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return assertBoundedNumber(parsed, spec, key);
}

export function assertSafeVoiceReferencePath(rawPath: string, label: string): string {
  const clean = String(rawPath || "").trim();
  if (!clean) return "";
  if (
    /[\r\n\0]/.test(clean)
    || clean.includes(":")
    || clean.startsWith("/")
    || clean.includes("\\")
  ) {
    throw new MediaPipelineConfigError(`${label} must be a safe relative file path`);
  }
  const normalized = path.posix.normalize(clean);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new MediaPipelineConfigError(`${label} must not traverse outside workspace`);
  }
  return normalized;
}

function buildEnvVoiceProfile(
  source: Record<string, string | undefined>,
  roleKey: "FEMALE" | "MALE",
  voiceId: "female_clone" | "male_clone",
  refPath: string,
  defaults: { cfg: number; steps: number; ecapaMinCosine: number; superResolution: false },
): UltimateVoiceProfile | undefined {
  const prefix = `DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__${roleKey}`;
  const promptWav = assertSafeVoiceReferencePath(
    source[`${prefix}_PROMPT_WAV_PATH`] ?? "",
    `${prefix}_PROMPT_WAV_PATH`,
  );
  const promptText = String(source[`${prefix}_PROMPT_TEXT`] ?? "").trim();
  const rawConsented = source[`${prefix}_CONSENTED`];
  const consentAt = String(source[`${prefix}_CONSENT_AT`] ?? "").trim();
  const consented = parseBool(rawConsented, false, `${prefix}_CONSENTED`);
  const hasExtended = Boolean(promptWav || promptText || consented || consentAt);
  if (!hasExtended) {
    return undefined;
  }
  return {
    speaker_id: voiceId,
    conditioning_mode: "ultimate",
    reference_wav_path: refPath,
    prompt_wav_path: promptWav,
    prompt_text: promptText,
    cfg: defaults.cfg,
    steps: defaults.steps,
    super_resolution: defaults.superResolution,
    ecapa_min_cosine: defaults.ecapaMinCosine,
    consent: {
      consented,
      consented_by: "owner",
      consented_at: consentAt,
    },
  };
}

export function resolveMediaPipelineSettingsFromEnv(
  source: Record<string, string | undefined> = process.env,
): MediaPipelineSettings {
  const settings: MediaPipelineSettings = structuredClone(defaultMediaSettings);

  const rawMode = String(firstNonEmptyEnv(source.DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MODE) ?? "default")
    .trim()
    .toLowerCase();
  if (rawMode !== "default" && rawMode !== "clone") {
    throw new MediaPipelineConfigError("DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MODE must be 'default' or 'clone'");
  }
  const voiceMode: TtsVoiceMode = rawMode;

  const femaleRef = assertSafeVoiceReferencePath(
    source.DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_REF_PATH ?? "",
    "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__FEMALE_REF_PATH",
  );
  const maleRef = assertSafeVoiceReferencePath(
    source.DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_REF_PATH ?? "",
    "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MALE_REF_PATH",
  );
  const ttsCfg = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__CFG,
    DEFAULT_CLONE_CFG,
    BOUNDS.ttsCfg,
    "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__CFG",
  );
  const ttsSteps = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__STEPS,
    DEFAULT_CLONE_STEPS,
    BOUNDS.ttsSteps,
    "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__STEPS",
  );
  const ttsEcapaMin = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__ECAPA_MIN_COSINE,
    DEFAULT_ECAPA_MIN_COSINE,
    BOUNDS.ttsEcapaMinCosine,
    "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__ECAPA_MIN_COSINE",
  );
  const ttsSuperRes = parseBool(
    source.DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__SUPER_RESOLUTION,
    false,
    "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__SUPER_RESOLUTION",
  );
  if (ttsSuperRes) {
    throw new MediaPipelineConfigError(
      "DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__SUPER_RESOLUTION must be false",
    );
  }
  const voiceDefaults = {
    cfg: ttsCfg,
    steps: ttsSteps,
    ecapaMinCosine: ttsEcapaMin,
    superResolution: false as const,
  };
  const femaleProfile = buildEnvVoiceProfile(source, "FEMALE", "female_clone", femaleRef, voiceDefaults);
  const maleProfile = buildEnvVoiceProfile(source, "MALE", "male_clone", maleRef, voiceDefaults);

  const rawProfile = String(
    firstNonEmptyEnv(source.DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__ACTIVE) ?? "shorts_9x16",
  ).trim();
  if (!Object.hasOwn(VIDEO_PROFILES, rawProfile)) {
    throw new MediaPipelineConfigError(
      `Unsupported DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__ACTIVE '${rawProfile}'`,
    );
  }
  const profileName = rawProfile as VideoProfileName;
  const dims = VIDEO_PROFILES[profileName];

  const minS = parseEnvBoundedNumber(
    firstNonEmptyEnv(
      source.DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MIN_S,
      source.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__SCRIPT_5N1K__MIN_SECONDS,
    ),
    15,
    BOUNDS.minSeconds,
    "DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MIN_S",
  );
  const maxS = parseEnvBoundedNumber(
    firstNonEmptyEnv(
      source.DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MAX_S,
      source.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__SCRIPT_5N1K__MAX_SECONDS,
    ),
    45,
    BOUNDS.maxSeconds,
    "DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MAX_S",
  );
  const hardCapS = parseEnvBoundedNumber(
    firstNonEmptyEnv(source.DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__HARD_CAP_S),
    Math.max(45, maxS),
    BOUNDS.hardCapSeconds,
    "DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__HARD_CAP_S",
  );

  const subtitles = parseBool(
    source.DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__SUBTITLES,
    true,
    "DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__SUBTITLES",
  );
  const stripMetadata = parseBool(
    source.DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__STRIP_METADATA,
    true,
    "DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__STRIP_METADATA",
  );

  const targetLufs = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__LOUDNESS__TARGET_LUFS,
    -14,
    BOUNDS.targetLufs,
    "DEN_VIDEO_MEDIA__CONFIG__LOUDNESS__TARGET_LUFS",
  );
  const truePeakLimitDbtp = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__LOUDNESS__TRUE_PEAK_LIMIT_DBTP,
    -1.5,
    BOUNDS.truePeakDbtp,
    "DEN_VIDEO_MEDIA__CONFIG__LOUDNESS__TRUE_PEAK_LIMIT_DBTP",
  );

  const audioQaPadPreMs = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__PAD_PRE_MS,
    DEFAULT_AUDIO_QA_SETTINGS.pad_pre_ms,
    BOUNDS.audioQaPadMs,
    "DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__PAD_PRE_MS",
  );
  const audioQaPadPostMs = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__PAD_POST_MS,
    DEFAULT_AUDIO_QA_SETTINGS.pad_post_ms,
    BOUNDS.audioQaPadMs,
    "DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__PAD_POST_MS",
  );
  const audioQaEdgeFadeMs = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__EDGE_FADE_MS,
    DEFAULT_AUDIO_QA_SETTINGS.edge_fade_ms,
    BOUNDS.audioQaFadeMs,
    "DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__EDGE_FADE_MS",
  );
  const audioQaCrossfadeMs = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__CROSSFADE_MS,
    DEFAULT_AUDIO_QA_SETTINGS.crossfade_ms,
    BOUNDS.audioQaCrossfadeMs,
    "DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__CROSSFADE_MS",
  );
  const audioQaSentenceGapMs = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__SENTENCE_GAP_MS,
    DEFAULT_AUDIO_QA_SETTINGS.sentence_gap_ms,
    BOUNDS.audioQaGapMs,
    "DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__SENTENCE_GAP_MS",
  );
  const audioQaTurnGapMs = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__TURN_GAP_MS,
    DEFAULT_AUDIO_QA_SETTINGS.turn_gap_ms,
    BOUNDS.audioQaGapMs,
    "DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__TURN_GAP_MS",
  );
  const audioQaEdgeClipRelDb = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__EDGE_CLIP_REL_DB,
    DEFAULT_AUDIO_QA_SETTINGS.edge_clip_rel_db,
    BOUNDS.audioQaClipDb,
    "DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__EDGE_CLIP_REL_DB",
  );
  const audioQaPlacedEdgeRelDb = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__PLACED_EDGE_REL_DB,
    DEFAULT_AUDIO_QA_SETTINGS.placed_edge_rel_db,
    BOUNDS.audioQaClipDb,
    "DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__PLACED_EDGE_REL_DB",
  );
  const audioQaMaxRetries = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__MAX_RESYNTH_RETRIES,
    DEFAULT_AUDIO_QA_SETTINGS.max_resynth_retries,
    BOUNDS.audioQaRetries,
    "DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__MAX_RESYNTH_RETRIES",
  );
  const audioQaMaxAtempo = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__MAX_ATEMPO,
    DEFAULT_AUDIO_QA_SETTINGS.max_atempo,
    BOUNDS.audioQaMaxAtempo,
    "DEN_VIDEO_MEDIA__CONFIG__AUDIO_QA__MAX_ATEMPO",
  );

  const backgroundEnabled = parseBool(
    source.DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__ENABLED,
    true,
    "DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__ENABLED",
  );
  const rawPrefer = String(
    firstNonEmptyEnv(source.DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__PREFER) ?? "video",
  )
    .trim()
    .toLowerCase();
  if (rawPrefer !== "video" && rawPrefer !== "photo") {
    throw new MediaPipelineConfigError("DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__PREFER must be 'video' or 'photo'");
  }
  const backgroundDarken = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__DARKEN,
    0.55,
    BOUNDS.darken,
    "DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__DARKEN",
  );
  const kenBurnsZoomStart = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__KEN_BURNS_ZOOM_START,
    1.0,
    BOUNDS.kenBurnsZoom,
    "DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__KEN_BURNS_ZOOM_START",
  );
  const kenBurnsZoomEnd = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__KEN_BURNS_ZOOM_END,
    1.12,
    BOUNDS.kenBurnsZoom,
    "DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__KEN_BURNS_ZOOM_END",
  );
  const kenBurnsPan = String(
    firstNonEmptyEnv(source.DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__KEN_BURNS_PAN) ?? "center",
  ).trim() || "center";
  const safeZoneLeft = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__SAFE_ZONE_LEFT,
    120,
    BOUNDS.safeZoneInset,
    "DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__SAFE_ZONE_LEFT",
  );
  const safeZoneRight = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__SAFE_ZONE_RIGHT,
    192,
    BOUNDS.safeZoneInset,
    "DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__SAFE_ZONE_RIGHT",
  );
  const safeZoneTop = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__SAFE_ZONE_TOP,
    240,
    BOUNDS.safeZoneInset,
    "DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__SAFE_ZONE_TOP",
  );
  const safeZoneBottom = parseEnvBoundedNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__SAFE_ZONE_BOTTOM,
    470,
    BOUNDS.safeZoneInset,
    "DEN_VIDEO_MEDIA__CONFIG__BACKGROUND__SAFE_ZONE_BOTTOM",
  );

  const forbiddenTerms = String(source.DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS ?? "")
    .split(",")
    .map((term) => term.trim())
    .filter(Boolean);

  const rawToneEmotions = firstNonEmptyEnv(
    source.DEN_VIDEO_MEDIA__EDITORIAL__CONFIG__TONE__EMOTIONS_SELECTED,
    source.DEN_VIDEO_EDITORIAL__CONFIG__TONE__EMOTIONS_SELECTED,
  );
  let selectedEmotions = ["heyecan", "müjde", "merak"];
  if (rawToneEmotions !== undefined) {
    try {
      selectedEmotions = parseSelectedEmotions(rawToneEmotions);
    } catch (err) {
      throw new MediaPipelineConfigError(err instanceof Error ? err.message : String(err));
    }
  }
  const toneIntensity = parseEnvBoundedNumber(
    firstNonEmptyEnv(
      source.DEN_VIDEO_MEDIA__EDITORIAL__CONFIG__TONE__INTENSITY,
      source.DEN_VIDEO_EDITORIAL__CONFIG__TONE__INTENSITY,
    ),
    0.7,
    BOUNDS.toneIntensity,
    "DEN_VIDEO_EDITORIAL__CONFIG__TONE__INTENSITY",
  );
  const factsOverrideTone = parseBool(
    firstNonEmptyEnv(
      source.DEN_VIDEO_MEDIA__EDITORIAL__CONFIG__TONE__FACTS_OVERRIDE_TONE,
      source.DEN_VIDEO_EDITORIAL__CONFIG__TONE__FACTS_OVERRIDE_TONE,
    ),
    true,
    "DEN_VIDEO_EDITORIAL__CONFIG__TONE__FACTS_OVERRIDE_TONE",
  );
  if (!factsOverrideTone) {
    throw new MediaPipelineConfigError("DEN_VIDEO_EDITORIAL__CONFIG__TONE__FACTS_OVERRIDE_TONE must remain true");
  }
  const ttsStyleHint = String(
    firstNonEmptyEnv(
      source.DEN_VIDEO_MEDIA__EDITORIAL__CONFIG__TONE__TTS_STYLE_HINT,
      source.DEN_VIDEO_EDITORIAL__CONFIG__TONE__TTS_STYLE_HINT,
    ) ?? "",
  ).trim();

  settings.domains.editorial.screens.config.features.tone = {
    emotions_available: [...EMOTIONS_AVAILABLE],
    emotions_selected: selectedEmotions,
    intensity: toneIntensity,
    facts_override_tone: factsOverrideTone,
    ...(ttsStyleHint ? { tts_style_hint: ttsStyleHint } : {}),
  };
  settings.domains.editorial.screens.config.features.anonymity = {
    forbidden_terms: forbiddenTerms,
  };
  const dialogueEnabled = parseBool(
    source.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__ENABLED,
    true,
    "DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__ENABLED",
  );
  const dialogueMaxTurns = parseEnvBoundedNumber(
    source.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__MAX_TURNS,
    12,
    BOUNDS.dialogueMaxTurns,
    "DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__MAX_TURNS",
  );
  if (dialogueMaxTurns % 2 !== 0) {
    throw new MediaPipelineConfigError("DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__MAX_TURNS must be even");
  }
  const dialogueMaxQuestionWords = parseEnvBoundedNumber(
    source.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__MAX_QUESTION_WORDS,
    8,
    BOUNDS.dialogueMaxQuestionWords,
    "DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__MAX_QUESTION_WORDS",
  );
  const dropOptionalPairs = parseBool(
    source.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__DROP_OPTIONAL_PAIRS_TO_FIT,
    true,
    "DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__DROP_OPTIONAL_PAIRS_TO_FIT",
  );
  const minTurnGapMs = parseEnvBoundedNumber(
    source.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__MIN_TURN_GAP_MS,
    160,
    BOUNDS.dialogueMinTurnGapMs,
    "DEN_VIDEO_EDITORIAL__STORY_PIPELINE__DIALOGUE__MIN_TURN_GAP_MS",
  );
  settings.domains.editorial.screens.story_pipeline.features.dialogue = {
    enabled: dialogueEnabled,
    format: "two_speaker_qa",
    roles: { anchor: "female_clone", questioner: "male_clone" },
    turn_order: ["questioner", "anchor"],
    max_turns: dialogueMaxTurns,
    max_question_words: dialogueMaxQuestionWords,
    drop_optional_pairs_to_fit: dropOptionalPairs,
    min_turn_gap_ms: minTurnGapMs,
  };
  settings.domains.media.screens.config.features.video_profile = {
    active: profileName,
    width: dims.width,
    height: dims.height,
    fps: dims.fps,
    min_s: minS,
    max_s: maxS,
    hard_cap_s: hardCapS,
    subtitles,
    strip_metadata: stripMetadata,
  };
  settings.domains.media.screens.config.features.loudness = {
    target_lufs: targetLufs,
    true_peak_limit_dbtp: truePeakLimitDbtp,
  };
  settings.domains.media.screens.config.features.audio_qa = {
    ...DEFAULT_AUDIO_QA_SETTINGS,
    pad_pre_ms: audioQaPadPreMs,
    pad_post_ms: audioQaPadPostMs,
    edge_fade_ms: audioQaEdgeFadeMs,
    sentence_gap_ms: audioQaSentenceGapMs,
    turn_gap_ms: audioQaTurnGapMs,
    crossfade_ms: audioQaCrossfadeMs,
    edge_clip_rel_db: audioQaEdgeClipRelDb,
    placed_edge_rel_db: audioQaPlacedEdgeRelDb,
    max_resynth_retries: audioQaMaxRetries,
    max_atempo: audioQaMaxAtempo,
  };
  settings.domains.media.screens.config.features.background = {
    enabled: backgroundEnabled,
    prefer: rawPrefer,
    darken: backgroundDarken,
    ken_burns: {
      zoom_start: kenBurnsZoomStart,
      zoom_end: kenBurnsZoomEnd,
      pan: kenBurnsPan,
    },
    safe_zone: {
      left: safeZoneLeft,
      right: safeZoneRight,
      top: safeZoneTop,
      bottom: safeZoneBottom,
    },
    renditions: ["shorts_9x16", "x_portrait_720x1280"],
  };
  const voicesMap = {
    ...(femaleProfile ? { female_clone: femaleProfile } : {}),
    ...(maleProfile ? { male_clone: maleProfile } : {}),
  };
  settings.domains.media.screens.voice.features.tts_voice = {
    ...settings.domains.media.screens.voice.features.tts_voice,
    mode: voiceMode,
    cfg: ttsCfg,
    steps: ttsSteps,
    ecapa_min_cosine: ttsEcapaMin,
    super_resolution: false,
    reference_paths: {
      ...(femaleRef ? { female: femaleRef } : {}),
      ...(maleRef ? { male: maleRef } : {}),
    },
    ...(Object.keys(voicesMap).length > 0 ? { voices: voicesMap } : {}),
  };

  validateMediaPipelineSettings(settings);
  return settings;
}

export function validateMediaPipelineSettings(settings: MediaPipelineSettings): void {
  const vp = settings.domains?.media?.screens?.config?.features?.video_profile;
  if (!vp || typeof vp !== "object") {
    throw new MediaPipelineConfigError("Missing media.config.video_profile settings");
  }
  const active = String(vp.active ?? "");
  if (!Object.hasOwn(VIDEO_PROFILES, active)) {
    throw new MediaPipelineConfigError(`Invalid video_profile.active '${active}'`);
  }

  const minS = assertBoundedNumber(vp.min_s, BOUNDS.minSeconds, "video_profile.min_s");
  const maxS = assertBoundedNumber(vp.max_s, BOUNDS.maxSeconds, "video_profile.max_s");
  const hardCapS = assertBoundedNumber(vp.hard_cap_s, BOUNDS.hardCapSeconds, "video_profile.hard_cap_s");
  if (minS > maxS || maxS > hardCapS) {
    throw new MediaPipelineConfigError("video_profile duration bounds must satisfy 0 < min_s <= max_s <= hard_cap_s");
  }

  const loudness = settings.domains?.media?.screens?.config?.features?.loudness;
  assertBoundedNumber(loudness?.target_lufs, BOUNDS.targetLufs, "loudness.target_lufs");
  assertBoundedNumber(loudness?.true_peak_limit_dbtp, BOUNDS.truePeakDbtp, "loudness.true_peak_limit_dbtp");

  const background = settings.domains?.media?.screens?.config?.features?.background;
  if (background !== undefined) {
    if (typeof background.enabled !== "boolean") {
      throw new MediaPipelineConfigError("background.enabled must be a boolean");
    }
    if (background.prefer !== "video" && background.prefer !== "photo") {
      throw new MediaPipelineConfigError("background.prefer must be 'video' or 'photo'");
    }
    assertBoundedNumber(background.darken, BOUNDS.darken, "background.darken");
    const kb = background.ken_burns as Record<string, unknown> | undefined;
    if (kb !== undefined) {
      const zStart = assertBoundedNumber(kb.zoom_start, BOUNDS.kenBurnsZoom, "background.ken_burns.zoom_start");
      const zEnd = assertBoundedNumber(kb.zoom_end, BOUNDS.kenBurnsZoom, "background.ken_burns.zoom_end");
      if (zStart > zEnd) {
        throw new MediaPipelineConfigError("background.ken_burns.zoom_start must not exceed zoom_end");
      }
    }
    const sz = background.safe_zone as Record<string, unknown> | undefined;
    if (sz !== undefined) {
      const left = assertBoundedNumber(sz.left, BOUNDS.safeZoneInset, "background.safe_zone.left");
      const right = assertBoundedNumber(sz.right, BOUNDS.safeZoneInset, "background.safe_zone.right");
      const top = assertBoundedNumber(sz.top, BOUNDS.safeZoneInset, "background.safe_zone.top");
      const bottom = assertBoundedNumber(sz.bottom, BOUNDS.safeZoneInset, "background.safe_zone.bottom");
      const dims = VIDEO_PROFILES[active as VideoProfileName];
      if (left + right >= dims.width || top + bottom >= dims.height) {
        throw new MediaPipelineConfigError("background.safe_zone margins exceed video_profile dimensions");
      }
    }
  }

  const tts = settings.domains?.media?.screens?.voice?.features?.tts_voice;
  if (tts?.mode !== undefined && tts.mode !== "default" && tts.mode !== "clone") {
    throw new MediaPipelineConfigError("tts_voice.mode must be 'default' or 'clone'");
  }
  if (tts?.reference_paths !== undefined) {
    if (typeof tts.reference_paths !== "object" || tts.reference_paths === null || Array.isArray(tts.reference_paths)) {
      throw new MediaPipelineConfigError("tts_voice.reference_paths must be an object map");
    }
    for (const [k, val] of Object.entries(tts.reference_paths)) {
      if (val === undefined) continue;
      if (typeof val !== "string") {
        throw new MediaPipelineConfigError(`tts_voice.reference_paths.${k} must be a safe relative string path`);
      }
      if (val.trim() !== "") {
        assertSafeVoiceReferencePath(val, `tts_voice.reference_paths.${k}`);
      }
    }
  }
  if (tts?.super_resolution !== undefined && tts.super_resolution !== false) {
    throw new MediaPipelineConfigError("tts_voice.super_resolution must remain false");
  }
  if (tts?.voices !== undefined) {
    if (typeof tts.voices !== "object" || tts.voices === null || Array.isArray(tts.voices)) {
      throw new MediaPipelineConfigError("tts_voice.voices must be an object map");
    }
    for (const [voiceId, rawProfile] of Object.entries(tts.voices)) {
      try {
        validateUltimateVoiceProfile(voiceId, rawProfile as Record<string, unknown>);
      } catch (err) {
        if (err instanceof VoiceFidelityError) {
          throw new MediaPipelineConfigError(err.message);
        }
        throw err;
      }
    }
  }

  const tone = settings.domains?.editorial?.screens?.config?.features?.tone;
  if (tone !== undefined) {
    try {
      validateEditorialToneSettings(tone as Record<string, unknown>);
    } catch (err) {
      if (err instanceof EditorialToneError) {
        throw new MediaPipelineConfigError(err.message);
      }
      throw err;
    }
  }

  const dialogue = settings.domains?.editorial?.screens?.story_pipeline?.features?.dialogue;
  if (dialogue !== undefined) {
    try {
      validateEditorialDialogueSettings(dialogue as Record<string, unknown>);
    } catch (err) {
      if (err instanceof DialogueScriptError) {
        throw new MediaPipelineConfigError(err.message);
      }
      throw err;
    }
  }

  const rawAudioQa = settings.domains?.media?.screens?.config?.features?.audio_qa;
  if (rawAudioQa !== undefined) {
    try {
      validateAudioQaSettings(rawAudioQa as Record<string, unknown>);
    } catch (err) {
      if (err instanceof AudioQaError) {
        throw new MediaPipelineConfigError(err.message);
      }
      throw err;
    }
  }

  const xPublish = settings.domains?.publishing?.screens?.hitl_publish?.features?.x_publish;
  if (xPublish?.dry_run !== true) {
    throw new MediaPipelineConfigError("publishing.hitl_publish.x_publish.dry_run must remain true in media pipeline settings");
  }
}
