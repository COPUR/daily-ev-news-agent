import type { MediaPipelineSettings } from "./types.js";

export const DEFAULT_AUDIO_QA_SETTINGS = {
  per_sentence_synthesis: true,
  vad_trim: { rel_db: -30, margin_pre_ms: 120, margin_post_ms: 200 },
  edge_fade_ms: 20,
  pad_pre_ms: 120,
  pad_post_ms: 180,
  sentence_gap_ms: 140,
  turn_gap_ms: 260,
  crossfade_ms: 30,
  edge_clip_rel_db: -24,
  edge_clip_window_ms: 25,
  max_resynth_retries: 2,
  placed_edge_rel_db: -30,
  placed_edge_window_ms: 60,
  max_atempo: 1.03,
} as const;

export const DEFAULT_TARGET_LUFS = -14;
export const DEFAULT_LOUDNESS_TOLERANCE_LUFS = 1;
export const DEFAULT_TRUE_PEAK_DBTP = -1.5;

const AUDIO_QA_BOUNDS = {
  vadRelDb: { min: -60, max: -6, integer: false },
  marginMs: { min: 0, max: 500, integer: true },
  edgeFadeMs: { min: 5, max: 100, integer: true },
  padMs: { min: 0, max: 1000, integer: true },
  sentenceGapMs: { min: 60, max: 1000, integer: true },
  turnGapMs: { min: 160, max: 2000, integer: true },
  crossfadeMs: { min: 10, max: 200, integer: true },
  edgeClipRelDb: { min: -48, max: -6, integer: false },
  windowMs: { min: 10, max: 120, integer: true },
  maxResynthRetries: { min: 0, max: 5, integer: true },
  placedEdgeRelDb: { min: -60, max: -12, integer: false },
  maxAtempo: { min: 1.0, max: 1.03, integer: false },
} as const;

export type AudioQaErrorCode =
  | "invalid_audio_qa_config"
  | "clipped_sentence_unresolved"
  | "placed_clip_detected"
  | "loudness_out_of_range"
  | "missing_scripted_words";

export class AudioQaError extends Error {
  readonly statusCode = 400;
  readonly code: AudioQaErrorCode;

  constructor(code: AudioQaErrorCode, message: string) {
    super(message);
    this.name = "AudioQaError";
    this.code = code;
  }
}

export interface VadTrimConfig {
  rel_db: number;
  margin_pre_ms: number;
  margin_post_ms: number;
}

export interface ValidatedAudioQaSettings {
  per_sentence_synthesis: boolean;
  vad_trim: VadTrimConfig;
  edge_fade_ms: number;
  pad_pre_ms: number;
  pad_post_ms: number;
  sentence_gap_ms: number;
  turn_gap_ms: number;
  crossfade_ms: number;
  edge_clip_rel_db: number;
  edge_clip_window_ms: number;
  max_resynth_retries: number;
  placed_edge_rel_db: number;
  placed_edge_window_ms: number;
  max_atempo: number;
}

export interface AudioQaPlan {
  perSentenceSynthesis: boolean;
  vadTrim: VadTrimConfig;
  edgeFadeMs: number;
  padPreMs: number;
  padPostMs: number;
  sentenceGapMs: number;
  turnGapMs: number;
  crossfadeMs: number;
  edgeClipRelDb: number;
  edgeClipWindowMs: number;
  maxResynthRetries: number;
  placedEdgeRelDb: number;
  placedEdgeWindowMs: number;
  maxAtempo: number;
  targetLufs: number;
  truePeakLimitDbtp: number;
}

export interface RawSentenceSample {
  sentence_id: string;
  text: string;
  seed: number;
  onset_25ms_rel_db: number;
  offset_25ms_rel_db: number;
  retries?: Array<{
    seed: number;
    onset_25ms_rel_db: number;
    offset_25ms_rel_db: number;
  }>;
}

export interface EdgeClipEvent {
  sentence_id: string;
  edge: "onset" | "offset" | "both";
  rel_db: number;
  seed_from: number;
  seed_to: number;
  retry_index: number;
  resolved: boolean;
}

export interface ResolveEdgeClipsResult {
  cleanSentences: Array<{
    sentence_id: string;
    text: string;
    seed: number;
    onset_25ms_rel_db: number;
    offset_25ms_rel_db: number;
  }>;
  clipEvents: EdgeClipEvent[];
  totalResyntheses: number;
}

export interface PlacedSentenceCheckResult {
  sentence_id: string;
  onset_60ms_rel_db: number;
  offset_60ms_rel_db: number;
  passed: boolean;
}

export interface FinalAudioQaReport {
  clipCheck: PlacedSentenceCheckResult[];
  loudness: { integrated_lufs: number; true_peak_dbtp: number };
  missingWords: string[];
  passed: true;
}

function boundedNumber(
  raw: unknown,
  fallback: number,
  spec: { min: number; max: number; integer: boolean },
  label: string,
): number {
  const val = raw === undefined ? fallback : raw;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new AudioQaError("invalid_audio_qa_config", `${label} must be a finite number`);
  }
  if (spec.integer && !Number.isInteger(val)) {
    throw new AudioQaError("invalid_audio_qa_config", `${label} must be an integer`);
  }
  if (val < spec.min || val > spec.max) {
    throw new AudioQaError("invalid_audio_qa_config", `${label} must be between ${spec.min} and ${spec.max}`);
  }
  return val;
}

/** Validates `media.config.audio_qa` settings per ADR-0028 (margins, fades, crossfades, clip floors, atempo <= 1.03). */
export function validateAudioQaSettings(rawAudioQa: Record<string, unknown> | undefined): ValidatedAudioQaSettings {
  if (rawAudioQa !== undefined && (typeof rawAudioQa !== "object" || rawAudioQa === null || Array.isArray(rawAudioQa))) {
    throw new AudioQaError("invalid_audio_qa_config", "audio_qa must be a configuration object");
  }
  const src = rawAudioQa ?? {};
  if (src.per_sentence_synthesis !== undefined && typeof src.per_sentence_synthesis !== "boolean") {
    throw new AudioQaError("invalid_audio_qa_config", "audio_qa.per_sentence_synthesis must be a boolean");
  }
  const rawVad = src.vad_trim;
  if (rawVad !== undefined && (typeof rawVad !== "object" || rawVad === null || Array.isArray(rawVad))) {
    throw new AudioQaError("invalid_audio_qa_config", "audio_qa.vad_trim must be an object");
  }
  const vadObj = (rawVad as Record<string, unknown> | undefined) ?? {};

  return {
    per_sentence_synthesis:
      src.per_sentence_synthesis === undefined ? DEFAULT_AUDIO_QA_SETTINGS.per_sentence_synthesis : Boolean(src.per_sentence_synthesis),
    vad_trim: {
      rel_db: boundedNumber(vadObj.rel_db, DEFAULT_AUDIO_QA_SETTINGS.vad_trim.rel_db, AUDIO_QA_BOUNDS.vadRelDb, "audio_qa.vad_trim.rel_db"),
      margin_pre_ms: boundedNumber(
        vadObj.margin_pre_ms,
        DEFAULT_AUDIO_QA_SETTINGS.vad_trim.margin_pre_ms,
        AUDIO_QA_BOUNDS.marginMs,
        "audio_qa.vad_trim.margin_pre_ms",
      ),
      margin_post_ms: boundedNumber(
        vadObj.margin_post_ms,
        DEFAULT_AUDIO_QA_SETTINGS.vad_trim.margin_post_ms,
        AUDIO_QA_BOUNDS.marginMs,
        "audio_qa.vad_trim.margin_post_ms",
      ),
    },
    edge_fade_ms: boundedNumber(src.edge_fade_ms, DEFAULT_AUDIO_QA_SETTINGS.edge_fade_ms, AUDIO_QA_BOUNDS.edgeFadeMs, "audio_qa.edge_fade_ms"),
    pad_pre_ms: boundedNumber(src.pad_pre_ms, DEFAULT_AUDIO_QA_SETTINGS.pad_pre_ms, AUDIO_QA_BOUNDS.padMs, "audio_qa.pad_pre_ms"),
    pad_post_ms: boundedNumber(src.pad_post_ms, DEFAULT_AUDIO_QA_SETTINGS.pad_post_ms, AUDIO_QA_BOUNDS.padMs, "audio_qa.pad_post_ms"),
    sentence_gap_ms: boundedNumber(
      src.sentence_gap_ms,
      DEFAULT_AUDIO_QA_SETTINGS.sentence_gap_ms,
      AUDIO_QA_BOUNDS.sentenceGapMs,
      "audio_qa.sentence_gap_ms",
    ),
    turn_gap_ms: boundedNumber(src.turn_gap_ms, DEFAULT_AUDIO_QA_SETTINGS.turn_gap_ms, AUDIO_QA_BOUNDS.turnGapMs, "audio_qa.turn_gap_ms"),
    crossfade_ms: boundedNumber(src.crossfade_ms, DEFAULT_AUDIO_QA_SETTINGS.crossfade_ms, AUDIO_QA_BOUNDS.crossfadeMs, "audio_qa.crossfade_ms"),
    edge_clip_rel_db: boundedNumber(
      src.edge_clip_rel_db,
      DEFAULT_AUDIO_QA_SETTINGS.edge_clip_rel_db,
      AUDIO_QA_BOUNDS.edgeClipRelDb,
      "audio_qa.edge_clip_rel_db",
    ),
    edge_clip_window_ms: boundedNumber(
      src.edge_clip_window_ms,
      DEFAULT_AUDIO_QA_SETTINGS.edge_clip_window_ms,
      AUDIO_QA_BOUNDS.windowMs,
      "audio_qa.edge_clip_window_ms",
    ),
    max_resynth_retries: boundedNumber(
      src.max_resynth_retries,
      DEFAULT_AUDIO_QA_SETTINGS.max_resynth_retries,
      AUDIO_QA_BOUNDS.maxResynthRetries,
      "audio_qa.max_resynth_retries",
    ),
    placed_edge_rel_db: boundedNumber(
      src.placed_edge_rel_db,
      DEFAULT_AUDIO_QA_SETTINGS.placed_edge_rel_db,
      AUDIO_QA_BOUNDS.placedEdgeRelDb,
      "audio_qa.placed_edge_rel_db",
    ),
    placed_edge_window_ms: boundedNumber(
      src.placed_edge_window_ms,
      DEFAULT_AUDIO_QA_SETTINGS.placed_edge_window_ms,
      AUDIO_QA_BOUNDS.windowMs,
      "audio_qa.placed_edge_window_ms",
    ),
    max_atempo: boundedNumber(src.max_atempo, DEFAULT_AUDIO_QA_SETTINGS.max_atempo, AUDIO_QA_BOUNDS.maxAtempo, "audio_qa.max_atempo"),
  };
}

/** Builds the ADR-0028 audio QA execution plan sent to `audio_qa` workers. */
export function buildAudioQaPlan(settings: MediaPipelineSettings): AudioQaPlan {
  const rawAudioQa = settings.domains?.media?.screens?.config?.features?.audio_qa as Record<string, unknown> | undefined;
  const cfg = validateAudioQaSettings(rawAudioQa);
  const rawLoudness = settings.domains?.media?.screens?.config?.features?.loudness;
  const targetLufs = typeof rawLoudness?.target_lufs === "number" ? rawLoudness.target_lufs : DEFAULT_TARGET_LUFS;
  const truePeakLimitDbtp =
    typeof rawLoudness?.true_peak_limit_dbtp === "number" ? rawLoudness.true_peak_limit_dbtp : DEFAULT_TRUE_PEAK_DBTP;

  return {
    perSentenceSynthesis: cfg.per_sentence_synthesis,
    vadTrim: cfg.vad_trim,
    edgeFadeMs: cfg.edge_fade_ms,
    padPreMs: cfg.pad_pre_ms,
    padPostMs: cfg.pad_post_ms,
    sentenceGapMs: cfg.sentence_gap_ms,
    turnGapMs: cfg.turn_gap_ms,
    crossfadeMs: cfg.crossfade_ms,
    edgeClipRelDb: cfg.edge_clip_rel_db,
    edgeClipWindowMs: cfg.edge_clip_window_ms,
    maxResynthRetries: cfg.max_resynth_retries,
    placedEdgeRelDb: cfg.placed_edge_rel_db,
    placedEdgeWindowMs: cfg.placed_edge_window_ms,
    maxAtempo: cfg.max_atempo,
    targetLufs,
    truePeakLimitDbtp,
  };
}

function classifyEdgeClip(
  onsetRelDb: number,
  offsetRelDb: number,
  thresholdDb: number,
): { clipped: boolean; edge: "onset" | "offset" | "both"; relDb: number } {
  const onsetBad = onsetRelDb > thresholdDb;
  const offsetBad = offsetRelDb > thresholdDb;
  if (onsetBad && offsetBad) {
    return { clipped: true, edge: "both", relDb: Math.max(onsetRelDb, offsetRelDb) };
  }
  if (onsetBad) {
    return { clipped: true, edge: "onset", relDb: onsetRelDb };
  }
  if (offsetBad) {
    return { clipped: true, edge: "offset", relDb: offsetRelDb };
  }
  return { clipped: false, edge: "onset", relDb: Math.max(onsetRelDb, offsetRelDb) };
}

/**
 * Checks each raw synthesized sentence for clipped onset/offset (`first/last 25 ms > -24 dB`)
 * and re-synthesizes with the next seed (max 2 retries), logging every retry event.
 */
export async function resolveSentenceEdgeClips(
  rawSentences: readonly RawSentenceSample[],
  options: {
    edgeClipRelDb?: number;
    maxResynthRetries?: number;
    resynthesize?: (
      sentenceId: string,
      nextSeed: number,
    ) => Promise<{ seed: number; onset_25ms_rel_db: number; offset_25ms_rel_db: number }>;
  } = {},
): Promise<ResolveEdgeClipsResult> {
  const edgeClipRelDb = options.edgeClipRelDb ?? DEFAULT_AUDIO_QA_SETTINGS.edge_clip_rel_db;
  const maxRetries = options.maxResynthRetries ?? DEFAULT_AUDIO_QA_SETTINGS.max_resynth_retries;
  const clipEvents: EdgeClipEvent[] = [];
  const cleanSentences: ResolveEdgeClipsResult["cleanSentences"] = [];
  let totalResyntheses = 0;

  for (const s of rawSentences) {
    let seed = s.seed;
    let onsetRelDb = s.onset_25ms_rel_db;
    let offsetRelDb = s.offset_25ms_rel_db;
    let status = classifyEdgeClip(onsetRelDb, offsetRelDb, edgeClipRelDb);
    let attempt = 0;

    while (status.clipped && attempt < maxRetries) {
      const nextSeedCandidate = s.retries?.[attempt];
      const nextSample =
        nextSeedCandidate
        ?? (options.resynthesize ? await options.resynthesize(s.sentence_id, seed + 1) : undefined);
      if (!nextSample) {
        break;
      }
      const nextStatus = classifyEdgeClip(
        nextSample.onset_25ms_rel_db,
        nextSample.offset_25ms_rel_db,
        edgeClipRelDb,
      );
      clipEvents.push({
        sentence_id: s.sentence_id,
        edge: status.edge,
        rel_db: status.relDb,
        seed_from: seed,
        seed_to: nextSample.seed,
        retry_index: attempt + 1,
        resolved: !nextStatus.clipped,
      });
      seed = nextSample.seed;
      onsetRelDb = nextSample.onset_25ms_rel_db;
      offsetRelDb = nextSample.offset_25ms_rel_db;
      status = nextStatus;
      attempt += 1;
      totalResyntheses += 1;
    }

    if (status.clipped) {
      throw new AudioQaError(
        "clipped_sentence_unresolved",
        `Sentence '${s.sentence_id}' remained clipped (${status.edge} ${status.relDb} dB > ${edgeClipRelDb} dB) after max ${maxRetries} retries (resynth exhausted)`,
      );
    }

    cleanSentences.push({
      sentence_id: s.sentence_id,
      text: s.text,
      seed,
      onset_25ms_rel_db: onsetRelDb,
      offset_25ms_rel_db: offsetRelDb,
    });
  }

  return { cleanSentences, clipEvents, totalResyntheses };
}

function tokenizeWordsTr(text: string): string[] {
  const matches = text.toLocaleLowerCase("tr-TR").match(/[\p{L}\p{N}]+/gu);
  return matches ?? [];
}

/**
 * Verifies post-mix audio QA on `dialogue_timeline.clip_check` (60 ms edges <= -30 dB),
 * EBU R128 loudness (`-14 +/- 1 LUFS`, `true_peak_dbtp <= -1.5 dBTP`), and STT scripted word coverage.
 */
export function evaluateFinalAudioQa(
  workerOutput: Record<string, unknown>,
  options: {
    scriptedText?: string;
    placedEdgeRelDb?: number;
    targetLufs?: number;
    loudnessToleranceLufs?: number;
    truePeakLimitDbtp?: number;
  } = {},
): FinalAudioQaReport {
  const placedEdgeRelDb = options.placedEdgeRelDb ?? DEFAULT_AUDIO_QA_SETTINGS.placed_edge_rel_db;
  const targetLufs = options.targetLufs ?? DEFAULT_TARGET_LUFS;
  const lufsTol = options.loudnessToleranceLufs ?? DEFAULT_LOUDNESS_TOLERANCE_LUFS;
  const truePeakLimitDbtp = options.truePeakLimitDbtp ?? DEFAULT_TRUE_PEAK_DBTP;

  const timeline = workerOutput.dialogue_timeline as Record<string, unknown> | undefined;
  const rawPlaced =
    (timeline?.clip_check as Record<string, unknown> | undefined)?.sentences ?? workerOutput.placed_sentences;
  if (!Array.isArray(rawPlaced) || rawPlaced.length === 0) {
    throw new AudioQaError("placed_clip_detected", "audio_qa output missing placed sentence 60 ms clip_check records");
  }

  const clipCheck: PlacedSentenceCheckResult[] = [];
  for (const item of rawPlaced) {
    const entry = (item ?? {}) as Record<string, unknown>;
    const sentenceId = String(entry.sentence_id ?? "");
    const onset = entry.onset_60ms_rel_db;
    const offset = entry.offset_60ms_rel_db;
    if (typeof onset !== "number" || !Number.isFinite(onset) || typeof offset !== "number" || !Number.isFinite(offset)) {
      throw new AudioQaError("placed_clip_detected", `Placed sentence '${sentenceId}' missing 60 ms edge energy readings`);
    }
    if (onset > placedEdgeRelDb || offset > placedEdgeRelDb) {
      throw new AudioQaError(
        "placed_clip_detected",
        `Placed sentence '${sentenceId}' exceeds ${placedEdgeRelDb} dB edge floor (onset=${onset} dB, offset=${offset} dB)`,
      );
    }
    clipCheck.push({
      sentence_id: sentenceId,
      onset_60ms_rel_db: onset,
      offset_60ms_rel_db: offset,
      passed: true,
    });
  }

  const rawLoudness = workerOutput.loudness as Record<string, unknown> | undefined;
  const lufs = rawLoudness?.integrated_lufs;
  const truePeak = rawLoudness?.true_peak_dbtp;
  if (typeof lufs !== "number" || !Number.isFinite(lufs)) {
    throw new AudioQaError("loudness_out_of_range", "audio_qa output missing loudness.integrated_lufs");
  }
  if (lufs < targetLufs - lufsTol || lufs > targetLufs + lufsTol) {
    throw new AudioQaError(
      "loudness_out_of_range",
      `Integrated loudness ${lufs} LUFS outside allowed ${targetLufs} +/- ${lufsTol} LUFS range`,
    );
  }
  if (typeof truePeak !== "number" || !Number.isFinite(truePeak) || truePeak > truePeakLimitDbtp) {
    throw new AudioQaError(
      "loudness_out_of_range",
      `Measured true peak ${String(truePeak)} dBTP exceeds maximum allowed ${truePeakLimitDbtp} dBTP`,
    );
  }

  const missingWords: string[] = [];
  const scripted = (options.scriptedText ?? "").trim();
  if (scripted) {
    const rawStt = typeof workerOutput.stt_transcript === "string" ? workerOutput.stt_transcript : "";
    const sttTokens = tokenizeWordsTr(rawStt);
    const remaining = new Map<string, number>();
    for (const token of sttTokens) {
      remaining.set(token, (remaining.get(token) ?? 0) + 1);
    }
    for (const word of tokenizeWordsTr(scripted)) {
      const count = remaining.get(word) ?? 0;
      if (count <= 0) {
        missingWords.push(word);
      } else {
        remaining.set(word, count - 1);
      }
    }
    if (missingWords.length > 0) {
      throw new AudioQaError(
        "missing_scripted_words",
        `Speech-to-text missing scripted words: ${missingWords.join(", ")}`,
      );
    }
  }

  return {
    clipCheck,
    loudness: { integrated_lufs: lufs, true_peak_dbtp: truePeak },
    missingWords,
    passed: true,
  };
}
