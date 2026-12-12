import path from "node:path";
import { defaultMediaSettings } from "./defaultSettings.js";
import type { MediaPipelineSettings } from "./types.js";

export type TtsVoiceMode = "default" | "clone";
export type VideoProfileName = "shorts_9x16" | "x_portrait_720x1280" | "landscape_16x9";

const VIDEO_PROFILES: Record<VideoProfileName, { width: number; height: number; fps: number }> = {
  shorts_9x16: { width: 1080, height: 1920, fps: 30 },
  x_portrait_720x1280: { width: 720, height: 1280, fps: 30 },
  landscape_16x9: { width: 1280, height: 720, fps: 25 },
};

export class MediaPipelineConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaPipelineConfigError";
  }
}

function parseBool(raw: string | undefined, fallback: boolean, key: string): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  throw new MediaPipelineConfigError(`${key} must be a boolean`);
}

function parseNumber(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  key: string,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new MediaPipelineConfigError(`${key} must be between ${min} and ${max}`);
  }
  return n;
}

export function assertSafeVoiceReferencePath(rawPath: string, label: string): string {
  const clean = String(rawPath || "").trim();
  if (!clean) return "";
  if (/[\r\n\0]/.test(clean) || /^[a-z]+:\/\//i.test(clean) || clean.startsWith("/") || clean.includes("\\")) {
    throw new MediaPipelineConfigError(`${label} must be a safe relative file path`);
  }
  const normalized = path.posix.normalize(clean);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new MediaPipelineConfigError(`${label} must not traverse outside workspace`);
  }
  return normalized;
}

export function resolveMediaPipelineSettingsFromEnv(
  source: Record<string, string | undefined> = process.env,
): MediaPipelineSettings {
  const settings: MediaPipelineSettings = structuredClone(defaultMediaSettings);

  const rawMode = String(source.DEN_VIDEO_MEDIA__CONFIG__TTS_VOICE__MODE ?? "default")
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

  const rawProfile = String(source.DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__ACTIVE ?? "shorts_9x16").trim();
  if (!(rawProfile in VIDEO_PROFILES)) {
    throw new MediaPipelineConfigError(
      `Unsupported DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__ACTIVE '${rawProfile}'`,
    );
  }
  const profileName = rawProfile as VideoProfileName;
  const dims = VIDEO_PROFILES[profileName];

  const minS = Math.round(
    parseNumber(
      source.DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MIN_S
        ?? source.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__SCRIPT_5N1K__MIN_SECONDS,
      15,
      5,
      120,
      "DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MIN_S",
    ),
  );
  const maxS = Math.round(
    parseNumber(
      source.DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MAX_S
        ?? source.DEN_VIDEO_EDITORIAL__STORY_PIPELINE__SCRIPT_5N1K__MAX_SECONDS,
      45,
      10,
      180,
      "DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__MAX_S",
    ),
  );
  const hardCapS = Math.round(
    parseNumber(
      source.DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__HARD_CAP_S,
      Math.max(45, maxS),
      10,
      180,
      "DEN_VIDEO_MEDIA__CONFIG__VIDEO_PROFILE__HARD_CAP_S",
    ),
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

  const targetLufs = parseNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__LOUDNESS__TARGET_LUFS,
    -14,
    -24,
    -9,
    "DEN_VIDEO_MEDIA__CONFIG__LOUDNESS__TARGET_LUFS",
  );
  const truePeakLimitDbtp = parseNumber(
    source.DEN_VIDEO_MEDIA__CONFIG__LOUDNESS__TRUE_PEAK_LIMIT_DBTP,
    -1.5,
    -6,
    -0.5,
    "DEN_VIDEO_MEDIA__CONFIG__LOUDNESS__TRUE_PEAK_LIMIT_DBTP",
  );

  const forbiddenTerms = String(source.DEN_EDITORIAL_ANONYMITY_FORBIDDEN_TERMS ?? "")
    .split(",")
    .map((term) => term.trim())
    .filter(Boolean);

  settings.domains.editorial.screens.config.features.anonymity = {
    forbidden_terms: forbiddenTerms,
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
  settings.domains.media.screens.voice.features.tts_voice = {
    ...settings.domains.media.screens.voice.features.tts_voice,
    mode: voiceMode,
    reference_paths: {
      ...(femaleRef ? { female: femaleRef } : {}),
      ...(maleRef ? { male: maleRef } : {}),
    },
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
  if (!(active in VIDEO_PROFILES)) {
    throw new MediaPipelineConfigError(`Invalid video_profile.active '${active}'`);
  }
  const minS = Number(vp.min_s ?? 15);
  const maxS = Number(vp.max_s ?? 45);
  const hardCapS = Number(vp.hard_cap_s ?? 45);
  if (!Number.isFinite(minS) || !Number.isFinite(maxS) || !Number.isFinite(hardCapS) || minS <= 0 || minS > maxS || maxS > hardCapS) {
    throw new MediaPipelineConfigError("video_profile duration bounds must satisfy 0 < min_s <= max_s <= hard_cap_s");
  }

  const loudness = settings.domains?.media?.screens?.config?.features?.loudness;
  const targetLufs = Number(loudness?.target_lufs ?? -14);
  const truePeak = Number(loudness?.true_peak_limit_dbtp ?? -1.5);
  if (!Number.isFinite(targetLufs) || targetLufs < -24 || targetLufs > -9) {
    throw new MediaPipelineConfigError("loudness.target_lufs must be between -24 and -9");
  }
  if (!Number.isFinite(truePeak) || truePeak < -6 || truePeak > -0.5) {
    throw new MediaPipelineConfigError("loudness.true_peak_limit_dbtp must be between -6 and -0.5");
  }

  const tts = settings.domains?.media?.screens?.voice?.features?.tts_voice;
  if (tts?.mode !== undefined && tts.mode !== "default" && tts.mode !== "clone") {
    throw new MediaPipelineConfigError("tts_voice.mode must be 'default' or 'clone'");
  }
  const refPaths = (tts?.reference_paths ?? {}) as Record<string, unknown>;
  for (const [k, val] of Object.entries(refPaths)) {
    if (typeof val === "string" && val.trim() !== "") {
      assertSafeVoiceReferencePath(val, `tts_voice.reference_paths.${k}`);
    }
  }

  const xPublish = settings.domains?.publishing?.screens?.hitl_publish?.features?.x_publish;
  if (xPublish && xPublish.dry_run !== true) {
    throw new MediaPipelineConfigError("publishing.hitl_publish.x_publish.dry_run must remain true in media pipeline settings");
  }
}
