import path from "node:path";

export const DEFAULT_CLONE_CFG = 2.5;
export const DEFAULT_CLONE_STEPS = 16;
export const DEFAULT_ECAPA_MIN_COSINE = 0.65;

const VOICE_BOUNDS = {
  cfg: { min: 1, max: 5, integer: false },
  steps: { min: 4, max: 64, integer: true },
  ecapaMinCosine: { min: 0, max: 1, integer: false },
} as const;

const SENSITIVE_LOG_KEY_RE =
  /^(api[_-]?key|access[_-]?token|refresh[_-]?token|bearer[_-]?token|token|secret|password|authorization|x[_-]?internal[_-]?authorization|confirmation|confirmationphrase)$/i;
const SENSITIVE_SUBSTR_RE = /(api[_-]?key|secret|token|password|private[_-]?key|credential)/i;
const INLINE_TOKEN_RE =
  /(hf_[A-Za-z0-9]{8,}|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{12,})/gi;

export type VoiceFidelityErrorCode =
  | "consent_required"
  | "invalid_voice_profile"
  | "low_similarity"
  | "invalid_tts_log";

export class VoiceFidelityError extends Error {
  readonly statusCode = 400;
  readonly code: VoiceFidelityErrorCode;

  constructor(code: VoiceFidelityErrorCode, message: string) {
    super(message);
    this.name = "VoiceFidelityError";
    this.code = code;
  }
}

export interface VoiceConsentRecord {
  consented: boolean;
  consented_by: string;
  consented_at: string;
}

export interface UltimateVoiceProfile {
  speaker_id: string;
  conditioning_mode: "ultimate";
  reference_wav_path: string;
  prompt_wav_path: string;
  prompt_text: string;
  cfg: number;
  steps: number;
  super_resolution: false;
  ecapa_min_cosine: number;
  consent?: VoiceConsentRecord;
}

export interface TtsCloneRequestPlan {
  mode: "clone";
  voices: UltimateVoiceProfile[];
}

export interface EvaluatedVoiceMetric {
  voice_id: string;
  ecapa_cosine: number;
  resemblyzer_cosine?: number;
}

export interface TtsSimilarityEvaluation {
  voiceMetrics: EvaluatedVoiceMetric[];
  sanitizedCalls: Array<Record<string, unknown>>;
}

function assertSafeVoiceRelativePath(rawPath: unknown, label: string): string {
  const clean = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!clean) {
    throw new VoiceFidelityError("invalid_voice_profile", `${label} must be a non-empty safe relative path`);
  }
  if (/[\r\n\0]/.test(clean) || clean.includes(":") || clean.startsWith("/") || clean.includes("\\")) {
    throw new VoiceFidelityError("invalid_voice_profile", `${label} must be a safe relative path`);
  }
  const normalized = path.posix.normalize(clean);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new VoiceFidelityError("invalid_voice_profile", `${label} must not traverse outside workspace`);
  }
  return normalized;
}

function assertBoundedVoiceNumber(
  value: unknown,
  spec: { min: number; max: number; integer: boolean },
  label: string,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new VoiceFidelityError("invalid_voice_profile", `${label} must be a finite number`);
  }
  if (spec.integer && !Number.isInteger(value)) {
    throw new VoiceFidelityError("invalid_voice_profile", `${label} must be an integer`);
  }
  if (value < spec.min || value > spec.max) {
    throw new VoiceFidelityError("invalid_voice_profile", `${label} must be between ${spec.min} and ${spec.max}`);
  }
  return value;
}

/** Ensures explicit owner consent is recorded before cloning a voice. */
export function assertVoiceCloneConsent(
  voiceId: string,
  rawProfile: Record<string, unknown> | undefined,
): VoiceConsentRecord {
  const rawConsent = rawProfile && typeof rawProfile === "object" ? rawProfile.consent : undefined;
  if (!rawConsent || typeof rawConsent !== "object" || Array.isArray(rawConsent)) {
    throw new VoiceFidelityError("consent_required", `consent required for voice '${voiceId}' before cloning`);
  }
  const c = rawConsent as Record<string, unknown>;
  const consentedAt = typeof c.consented_at === "string" ? c.consented_at.trim() : "";
  const consentedBy = typeof c.consented_by === "string" ? c.consented_by.trim() : "";
  if (c.consented !== true || !consentedBy || !consentedAt || Number.isNaN(Date.parse(consentedAt))) {
    throw new VoiceFidelityError("consent_required", `consent required for voice '${voiceId}' before cloning`);
  }
  return {
    consented: true,
    consented_by: consentedBy,
    consented_at: consentedAt,
  };
}

/** Validates an ultimate voice cloning profile (ref + prompt + transcript + inference params). */
export function validateUltimateVoiceProfile(
  voiceId: string,
  rawProfile: Record<string, unknown>,
): UltimateVoiceProfile {
  if (!rawProfile || typeof rawProfile !== "object" || Array.isArray(rawProfile)) {
    throw new VoiceFidelityError("invalid_voice_profile", `voice '${voiceId}' profile must be an object`);
  }

  const conditioningMode = rawProfile.conditioning_mode ?? "ultimate";
  if (conditioningMode !== "ultimate") {
    throw new VoiceFidelityError(
      "invalid_voice_profile",
      `voice '${voiceId}' conditioning_mode must be 'ultimate' (received '${String(conditioningMode)}')`,
    );
  }

  const referenceWavPath = assertSafeVoiceRelativePath(
    rawProfile.reference_wav_path,
    `${voiceId}.reference_wav_path`,
  );
  const promptWavPath = assertSafeVoiceRelativePath(rawProfile.prompt_wav_path, `${voiceId}.prompt_wav_path`);

  const promptText = typeof rawProfile.prompt_text === "string" ? rawProfile.prompt_text.trim() : "";
  if (!promptText) {
    throw new VoiceFidelityError("invalid_voice_profile", `${voiceId}.prompt_text must be a non-empty transcript`);
  }

  const cfg =
    rawProfile.cfg === undefined
      ? DEFAULT_CLONE_CFG
      : assertBoundedVoiceNumber(rawProfile.cfg, VOICE_BOUNDS.cfg, `${voiceId}.cfg`);
  const steps =
    rawProfile.steps === undefined
      ? DEFAULT_CLONE_STEPS
      : assertBoundedVoiceNumber(rawProfile.steps, VOICE_BOUNDS.steps, `${voiceId}.steps`);
  if (rawProfile.super_resolution !== undefined && rawProfile.super_resolution !== false) {
    throw new VoiceFidelityError(
      "invalid_voice_profile",
      `${voiceId}.super_resolution must be false to prevent metal-sheen artifacts`,
    );
  }
  const ecapaMinCosine =
    rawProfile.ecapa_min_cosine === undefined
      ? DEFAULT_ECAPA_MIN_COSINE
      : assertBoundedVoiceNumber(rawProfile.ecapa_min_cosine, VOICE_BOUNDS.ecapaMinCosine, `${voiceId}.ecapa_min_cosine`);

  const speakerId =
    typeof rawProfile.speaker_id === "string" && rawProfile.speaker_id.trim()
      ? rawProfile.speaker_id.trim()
      : voiceId;

  const profile: UltimateVoiceProfile = {
    speaker_id: speakerId,
    conditioning_mode: "ultimate",
    reference_wav_path: referenceWavPath,
    prompt_wav_path: promptWavPath,
    prompt_text: promptText,
    cfg,
    steps,
    super_resolution: false,
    ecapa_min_cosine: ecapaMinCosine,
  };

  if (rawProfile.consent && typeof rawProfile.consent === "object" && !Array.isArray(rawProfile.consent)) {
    const c = rawProfile.consent as Record<string, unknown>;
    profile.consent = {
      consented: c.consented === true,
      consented_by: typeof c.consented_by === "string" ? c.consented_by : "owner",
      consented_at: typeof c.consented_at === "string" ? c.consented_at : "",
    };
  }

  return profile;
}

/** Builds a validated, consent-checked cloning plan for the two-speaker TTS stage. */
export function buildTtsCloneRequestPlan(
  ttsVoiceConfig: Record<string, unknown>,
  requestedVoices?: string[],
): TtsCloneRequestPlan {
  if (!ttsVoiceConfig || typeof ttsVoiceConfig !== "object" || Array.isArray(ttsVoiceConfig)) {
    throw new VoiceFidelityError("consent_required", "consent required: missing tts_voice configuration");
  }
  if (ttsVoiceConfig.super_resolution !== undefined && ttsVoiceConfig.super_resolution !== false) {
    throw new VoiceFidelityError("invalid_voice_profile", "tts_voice.super_resolution must remain false");
  }

  const rawVoices =
    ttsVoiceConfig.voices && typeof ttsVoiceConfig.voices === "object" && !Array.isArray(ttsVoiceConfig.voices)
      ? (ttsVoiceConfig.voices as Record<string, Record<string, unknown>>)
      : {};

  const configuredIds = Object.keys(rawVoices);
  const voiceIds =
    Array.isArray(requestedVoices) && requestedVoices.length > 0
      ? requestedVoices
      : configuredIds.length > 0
        ? configuredIds
        : ["female_clone", "male_clone"];

  const voices: UltimateVoiceProfile[] = [];
  for (const voiceId of voiceIds) {
    const rawProfile = rawVoices[voiceId];
    const consent = assertVoiceCloneConsent(voiceId, rawProfile);
    const validated = validateUltimateVoiceProfile(voiceId, rawProfile);
    voices.push({ ...validated, consent });
  }

  return { mode: "clone", voices };
}

function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (typeof value === "string") {
    return value.replace(INLINE_TOKEN_RE, "[REDACTED]");
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_LOG_KEY_RE.test(k) || SENSITIVE_SUBSTR_RE.test(k)) {
        continue;
      }
      out[k] = sanitizeLogValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** Strips sensitive keys and token literals from any persisted TTS worker output payload. */
export function sanitizeTtsOutputRecord(record: Record<string, unknown>): Record<string, unknown> {
  return sanitizeLogValue(record) as Record<string, unknown>;
}

/** Validates and strips secrets from a `tts_calls.jsonl` call record. */
export function formatRedactedTtsCallLogEntry(record: Record<string, unknown>): Record<string, unknown> {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new VoiceFidelityError("invalid_tts_log", "tts_calls entry must be an object");
  }
  const cacheMode = typeof record.prompt_cache_mode === "string" ? record.prompt_cache_mode.trim() : "";
  if (!cacheMode) {
    throw new VoiceFidelityError("invalid_tts_log", "tts_calls entry requires non-empty prompt_cache_mode");
  }
  const shape = record.ref_audio_feat_shape;
  if (
    !Array.isArray(shape)
    || shape.length === 0
    || !shape.every((dim) => typeof dim === "number" && Number.isInteger(dim) && dim > 0)
  ) {
    throw new VoiceFidelityError(
      "invalid_tts_log",
      "tts_calls entry requires non-empty positive integer array ref_audio_feat_shape",
    );
  }

  return sanitizeLogValue(record) as Record<string, unknown>;
}

/** Evaluates per-voice ECAPA similarity against the floor (>= 0.65) and sanitizes TTS call logs. */
export function evaluateTtsSimilarityAndLogs(
  workerOutput: Record<string, unknown>,
  options: { requestedVoices: string[]; minEcapaCosine?: number; minEcapaByVoice?: Record<string, number> },
): TtsSimilarityEvaluation {
  const defaultMinEcapa = options.minEcapaCosine ?? DEFAULT_ECAPA_MIN_COSINE;
  const rawMetrics = workerOutput.voice_metrics;
  if (!rawMetrics || typeof rawMetrics !== "object" || Array.isArray(rawMetrics)) {
    throw new VoiceFidelityError("low_similarity", "tts_two_speaker output missing voice_metrics for ECAPA gate");
  }

  const metricsMap = rawMetrics as Record<string, unknown>;
  const voiceMetrics: EvaluatedVoiceMetric[] = [];

  for (const voiceId of options.requestedVoices) {
    const voiceMinEcapa = options.minEcapaByVoice?.[voiceId] ?? defaultMinEcapa;
    const entry = metricsMap[voiceId];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new VoiceFidelityError(
        "low_similarity",
        `ECAPA similarity missing for voice '${voiceId}' (required >= ${voiceMinEcapa.toFixed(2)})`,
      );
    }
    const ecapa = (entry as Record<string, unknown>).ecapa_cosine;
    if (typeof ecapa !== "number" || !Number.isFinite(ecapa)) {
      throw new VoiceFidelityError(
        "low_similarity",
        `ECAPA similarity for voice '${voiceId}' must be a finite number`,
      );
    }
    if (ecapa < voiceMinEcapa) {
      throw new VoiceFidelityError(
        "low_similarity",
        `ECAPA cosine similarity ${ecapa.toFixed(3)} for voice '${voiceId}' is below minimum threshold ${voiceMinEcapa.toFixed(2)}`,
      );
    }
    const resemblyzer = (entry as Record<string, unknown>).resemblyzer_cosine;
    voiceMetrics.push({
      voice_id: voiceId,
      ecapa_cosine: ecapa,
      ...(typeof resemblyzer === "number" && Number.isFinite(resemblyzer) ? { resemblyzer_cosine: resemblyzer } : {}),
    });
  }

  const rawCalls = workerOutput.tts_calls;
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) {
    throw new VoiceFidelityError("invalid_tts_log", "tts_two_speaker output requires non-empty tts_calls audit records");
  }

  const sanitizedCalls = rawCalls.map((call) => formatRedactedTtsCallLogEntry(call as Record<string, unknown>));
  return { voiceMetrics, sanitizedCalls };
}
