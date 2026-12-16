/** Required 5N1K journalistic coverage dimensions for anchor turns (ADR-0025 / DEN-102). */
export const FIVE_N1K_DIMENSIONS = ["ne", "kim", "nerede", "ne_zaman", "neden", "nasil"] as const;

export type FiveN1KDimension = (typeof FIVE_N1K_DIMENSIONS)[number];
export type DialogueRole = "questioner" | "anchor";
export type VoiceRoleTarget = "female_clone" | "male_clone";

export interface EditorialDialogueRoles {
  anchor: VoiceRoleTarget;
  questioner: VoiceRoleTarget;
}

export interface EditorialDialogueSettings {
  enabled: boolean;
  format: "two_speaker_qa";
  roles: EditorialDialogueRoles;
  turn_order: ["questioner", "anchor"];
  max_turns: number;
  max_question_words: number;
  drop_optional_pairs_to_fit: boolean;
  min_turn_gap_ms: number;
}

export interface DialogueTurn {
  role: DialogueRole;
  voice?: VoiceRoleTarget;
  theme: string;
  text: string;
  head: string;
  sub: string;
  optional: boolean;
  fiveN1k?: FiveN1KDimension[];
  durationS?: number;
}

export interface TimelineFitPlan {
  keptTurns: DialogueTurn[];
  droppedPairIndices: number[];
  turnGapMs: number;
  atempo: number;
  speechDurationS: number;
  totalDurationS: number;
}

export type DialogueScriptErrorCode =
  | "invalid_dialogue_config"
  | "insufficient_sources"
  | "invalid_dialogue_turns"
  | "question_word_limit_exceeded"
  | "missing_5n1k_coverage"
  | "anonymity_term_violation"
  | "duration_fit_exceeded";

/** Domain error raised on invalid dialogue config, turn/5N1K/anonymity contract violations, or un-fittable timelines. */
export class DialogueScriptError extends Error {
  readonly statusCode = 400;
  readonly code: DialogueScriptErrorCode;

  constructor(code: DialogueScriptErrorCode, message: string) {
    super(message);
    this.name = "DialogueScriptError";
    this.code = code;
  }
}

const DEFAULT_ROLES: EditorialDialogueRoles = {
  anchor: "female_clone",
  questioner: "male_clone",
};

const REQUIRED_TURN_ORDER: ["questioner", "anchor"] = ["questioner", "anchor"];
const FIVE_N1K_SET = new Set<string>(FIVE_N1K_DIMENSIONS);

function readBoundedInteger(value: unknown, fallback: number, min: number, max: number, label: string): number {
  const effective = value === undefined ? fallback : value;
  if (typeof effective !== "number" || !Number.isInteger(effective) || effective < min || effective > max) {
    throw new DialogueScriptError("invalid_dialogue_config", `${label} must be an integer between ${min} and ${max}`);
  }
  return effective;
}

/** Counts whitespace-delimited words in Turkish/Latin dialogue text. */
export function countWords(text: string): number {
  const clean = String(text ?? "").trim();
  if (!clean) return 0;
  return clean.split(/\s+/).filter(Boolean).length;
}

/** Validates and normalizes `editorial.story_pipeline.dialogue` schema settings per ADR-0025. */
export function validateEditorialDialogueSettings(raw: Record<string, unknown>): EditorialDialogueSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DialogueScriptError("invalid_dialogue_config", "editorial.story_pipeline.dialogue must be an object");
  }
  if (typeof raw.enabled !== "boolean") {
    throw new DialogueScriptError("invalid_dialogue_config", "editorial.story_pipeline.dialogue.enabled must be a boolean");
  }
  const format = String(raw.format ?? "");
  if (format !== "two_speaker_qa") {
    throw new DialogueScriptError(
      "invalid_dialogue_config",
      "editorial.story_pipeline.dialogue.format must equal 'two_speaker_qa'",
    );
  }

  const rawRoles = (raw.roles && typeof raw.roles === "object" && !Array.isArray(raw.roles))
    ? (raw.roles as Record<string, unknown>)
    : DEFAULT_ROLES;
  if (rawRoles.anchor !== "female_clone") {
    throw new DialogueScriptError(
      "invalid_dialogue_config",
      "editorial.story_pipeline.dialogue.roles.anchor must be 'female_clone'",
    );
  }
  if (rawRoles.questioner !== "male_clone") {
    throw new DialogueScriptError(
      "invalid_dialogue_config",
      "editorial.story_pipeline.dialogue.roles.questioner must be 'male_clone'",
    );
  }

  const turnOrder = raw.turn_order;
  if (
    !Array.isArray(turnOrder)
    || turnOrder.length !== 2
    || turnOrder[0] !== REQUIRED_TURN_ORDER[0]
    || turnOrder[1] !== REQUIRED_TURN_ORDER[1]
  ) {
    throw new DialogueScriptError(
      "invalid_dialogue_config",
      "editorial.story_pipeline.dialogue.turn_order must be ['questioner', 'anchor']",
    );
  }

  const maxTurns = readBoundedInteger(raw.max_turns, 12, 2, 20, "editorial.story_pipeline.dialogue.max_turns");
  if (maxTurns % 2 !== 0) {
    throw new DialogueScriptError(
      "invalid_dialogue_config",
      "editorial.story_pipeline.dialogue.max_turns must be an even integer",
    );
  }
  const maxQuestionWords = readBoundedInteger(
    raw.max_question_words,
    8,
    3,
    15,
    "editorial.story_pipeline.dialogue.max_question_words",
  );
  const dropOptional = raw.drop_optional_pairs_to_fit === undefined ? true : raw.drop_optional_pairs_to_fit;
  if (typeof dropOptional !== "boolean") {
    throw new DialogueScriptError(
      "invalid_dialogue_config",
      "editorial.story_pipeline.dialogue.drop_optional_pairs_to_fit must be a boolean",
    );
  }
  const minTurnGapMs = readBoundedInteger(
    raw.min_turn_gap_ms,
    160,
    160,
    2000,
    "editorial.story_pipeline.dialogue.min_turn_gap_ms",
  );

  return {
    enabled: raw.enabled,
    format: "two_speaker_qa",
    roles: { anchor: "female_clone", questioner: "male_clone" },
    turn_order: ["questioner", "anchor"],
    max_turns: maxTurns,
    max_question_words: maxQuestionWords,
    drop_optional_pairs_to_fit: dropOptional,
    min_turn_gap_ms: minTurnGapMs,
  };
}

/** Builds deterministic two-speaker 5N1K dialogue prompt instructions for `script_dialogue`. */
export function buildTwoSpeakerDialoguePrompt(
  dialogue: EditorialDialogueSettings,
  tonePrompt?: string,
): string {
  const validated = validateEditorialDialogueSettings(dialogue as unknown as Record<string, unknown>);
  const lines = [
    `Format: ${validated.format}. Roller: questioner=${validated.roles.questioner}, anchor=${validated.roles.anchor}.`,
    `Sıra: ${validated.turn_order.join(" -> ")} (en fazla ${validated.max_turns} tur).`,
    `Soru turları en fazla ${validated.max_question_words} kelimelik kısa anket sorularıdır.`,
    "Anchor turları 5N1K (Ne, Kim, Nerede, Ne zaman, Neden, Nasıl) ögelerinin tamamını en az 2 doğrulanmış kaynağa dayanarak yanıtlar.",
    "Çıktı alanları: {role, theme, text, head, sub, optional}. Hiçbir anonimlik veya yasaklı terim içeremez.",
  ];
  if (tonePrompt && tonePrompt.trim()) {
    lines.push(tonePrompt.trim());
  }
  return lines.join(" ");
}

export interface ValidateDialogueTurnsOptions {
  sources?: readonly string[];
  maxTurns?: number;
  maxQuestionWords?: number;
  forbiddenTerms?: readonly string[];
  roles?: EditorialDialogueRoles;
}

function readDurationS(rawTurn: Record<string, unknown>): number | undefined {
  const candidate = rawTurn.durationS ?? rawTurn.duration_s;
  if (candidate === undefined) return undefined;
  if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate <= 0) {
    throw new DialogueScriptError("invalid_dialogue_turns", "Turn durationS must be a positive finite number");
  }
  return candidate;
}

/**
 * Validates emitted two-speaker Q/A dialogue turns against ADR-0025 & DEN-102 contracts:
 * >=2 sources, `questioner -> anchor` alternation, `<= maxQuestionWords` per question,
 * 5N1K anchor coverage (`ne, kim, nerede, ne_zaman, neden, nasil`), and zero anonymity terms.
 */
export function validateTwoSpeakerDialogueTurns(
  rawTurns: readonly Record<string, unknown>[],
  options: ValidateDialogueTurnsOptions = {},
): DialogueTurn[] {
  if (options.sources !== undefined) {
    const cleanSources = options.sources.map((s) => String(s ?? "").trim()).filter(Boolean);
    if (cleanSources.length < 2) {
      throw new DialogueScriptError("insufficient_sources", "Dialogue script requires at least 2 sources");
    }
  }

  const maxTurns = options.maxTurns ?? 12;
  const maxQuestionWords = options.maxQuestionWords ?? 8;
  const roles = options.roles ?? DEFAULT_ROLES;
  const forbidden = (options.forbiddenTerms ?? [])
    .map((t) => String(t ?? "").trim().toLocaleLowerCase("tr-TR"))
    .filter(Boolean);

  if (!Array.isArray(rawTurns) || rawTurns.length < 2 || rawTurns.length % 2 !== 0 || rawTurns.length > maxTurns) {
    throw new DialogueScriptError(
      "invalid_dialogue_turns",
      `Dialogue turns must contain an even count between 2 and ${maxTurns}`,
    );
  }

  const covered5n1k = new Set<FiveN1KDimension>();
  const normalizedTurns: DialogueTurn[] = [];

  for (let i = 0; i < rawTurns.length; i += 1) {
    const raw = rawTurns[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new DialogueScriptError("invalid_dialogue_turns", `Turn ${i} must be an object`);
    }
    const expectedRole: DialogueRole = i % 2 === 0 ? "questioner" : "anchor";
    if (raw.role !== expectedRole) {
      throw new DialogueScriptError(
        "invalid_dialogue_turns",
        `Turn ${i} violates turn_order questioner -> anchor (got '${String(raw.role)}')`,
      );
    }

    const theme = String(raw.theme ?? "").trim();
    const text = String(raw.text ?? "").trim();
    const head = String(raw.head ?? "").trim();
    const sub = String(raw.sub ?? "").trim();
    if (!theme || !text || !head || !sub || typeof raw.optional !== "boolean") {
      throw new DialogueScriptError(
        "invalid_dialogue_turns",
        `Turn ${i} must include non-empty theme, text, head, sub and boolean optional`,
      );
    }

    const combinedLower = `${theme} ${text} ${head} ${sub}`.toLocaleLowerCase("tr-TR");
    for (const term of forbidden) {
      if (combinedLower.includes(term)) {
        throw new DialogueScriptError(
          "anonymity_term_violation",
          `Anonymity term violation detected in dialogue turn ${i}: '${term}'`,
        );
      }
    }

    if (expectedRole === "questioner") {
      const words = countWords(text);
      if (words > maxQuestionWords) {
        throw new DialogueScriptError(
          "question_word_limit_exceeded",
          `Questioner turn ${i} has ${words} words, exceeding limit of ${maxQuestionWords} words`,
        );
      }
    }

    let turnFiveN1k: FiveN1KDimension[] | undefined;
    if (Array.isArray(raw.fiveN1k)) {
      turnFiveN1k = [];
      for (const dim of raw.fiveN1k) {
        const normDim = String(dim ?? "").trim().toLowerCase();
        if (!FIVE_N1K_SET.has(normDim)) {
          throw new DialogueScriptError("missing_5n1k_coverage", `Unknown 5N1K dimension '${normDim}'`);
        }
        const typed = normDim as FiveN1KDimension;
        turnFiveN1k.push(typed);
        if (expectedRole === "anchor") covered5n1k.add(typed);
      }
    }

    const durationS = readDurationS(raw);
    normalizedTurns.push({
      role: expectedRole,
      voice: expectedRole === "anchor" ? roles.anchor : roles.questioner,
      theme,
      text,
      head,
      sub,
      optional: raw.optional,
      ...(turnFiveN1k ? { fiveN1k: turnFiveN1k } : {}),
      ...(durationS !== undefined ? { durationS } : {}),
    });
  }

  const missing5n1k = FIVE_N1K_DIMENSIONS.filter((dim) => !covered5n1k.has(dim));
  if (missing5n1k.length > 0) {
    throw new DialogueScriptError(
      "missing_5n1k_coverage",
      `Anchor turns must cover all 5N1K dimensions; missing: ${missing5n1k.join(", ")}`,
    );
  }

  return normalizedTurns;
}

export interface FitTimelineOptions {
  hardCapS?: number;
  minGapMs?: number;
  initialGapMs?: number;
  maxAtempo?: number;
  dropOptionalPairsToFit?: boolean;
}

function sumDuration(turns: readonly DialogueTurn[], gapMs: number): { speechS: number; totalS: number } {
  const speechS = turns.reduce((acc, turn) => acc + (turn.durationS ?? 0), 0);
  const gapS = turns.length > 1 ? ((turns.length - 1) * gapMs) / 1000 : 0;
  return { speechS, totalS: Number((speechS + gapS).toFixed(4)) };
}

/**
 * Fits a two-speaker dialogue audio timeline within `hardCapS` (45 s default) per ADR-0025:
 * 1) Drop optional Q/A pairs first (tail-first),
 * 2) Shrink inter-turn pauses no below `minGapMs` (>= 160 ms),
 * 3) Apply `atempo <= maxAtempo` (1.03 max), failing closed if overrun still exceeds `1.03`.
 */
export function fitDialogueTimelineDuration(
  rawTurns: readonly Record<string, unknown>[],
  options: FitTimelineOptions = {},
): TimelineFitPlan {
  const hardCapS = options.hardCapS ?? 45;
  const minGapMs = options.minGapMs ?? 160;
  const initialGapMs = Math.max(minGapMs, options.initialGapMs ?? 250);
  const maxAtempo = options.maxAtempo ?? 1.03;
  const dropOptional = options.dropOptionalPairsToFit ?? true;

  if (!Array.isArray(rawTurns) || rawTurns.length < 2 || rawTurns.length % 2 !== 0) {
    throw new DialogueScriptError("invalid_dialogue_turns", "Timeline fitter requires non-empty Q/A turn pairs");
  }

  interface PairEntry {
    pairIndex: number;
    question: DialogueTurn;
    anchor: DialogueTurn;
    optional: boolean;
  }

  const pairs: PairEntry[] = [];
  for (let p = 0; p < rawTurns.length / 2; p += 1) {
    const qRaw = rawTurns[p * 2];
    const aRaw = rawTurns[p * 2 + 1];
    const qDur = readDurationS(qRaw);
    const aDur = readDurationS(aRaw);
    if (qDur === undefined || aDur === undefined) {
      throw new DialogueScriptError("invalid_dialogue_turns", `Pair ${p} turns require positive durationS`);
    }
    const question: DialogueTurn = {
      role: "questioner",
      voice: "male_clone",
      theme: String(qRaw.theme ?? ""),
      text: String(qRaw.text ?? ""),
      head: String(qRaw.head ?? ""),
      sub: String(qRaw.sub ?? ""),
      optional: Boolean(qRaw.optional),
      durationS: qDur,
    };
    const anchor: DialogueTurn = {
      role: "anchor",
      voice: "female_clone",
      theme: String(aRaw.theme ?? ""),
      text: String(aRaw.text ?? ""),
      head: String(aRaw.head ?? ""),
      sub: String(aRaw.sub ?? ""),
      optional: Boolean(aRaw.optional),
      durationS: aDur,
    };
    pairs.push({
      pairIndex: p,
      question,
      anchor,
      optional: question.optional || anchor.optional,
    });
  }

  const droppedPairIndices: number[] = [];
  let activePairs = [...pairs];
  let gapMs = initialGapMs;

  if (dropOptional) {
    while (sumDuration(activePairs.flatMap((pair) => [pair.question, pair.anchor]), gapMs).totalS > hardCapS) {
      let dropPos = -1;
      for (let idx = activePairs.length - 1; idx >= 0; idx -= 1) {
        if (activePairs[idx].optional) {
          dropPos = idx;
          break;
        }
      }
      if (dropPos === -1 || activePairs.length <= 1) break;
      const [removed] = activePairs.splice(dropPos, 1);
      droppedPairIndices.push(removed.pairIndex);
    }
  }

  const keptTurns = activePairs.flatMap((pair) => [pair.question, pair.anchor]);
  let { speechS, totalS } = sumDuration(keptTurns, gapMs);

  if (totalS > hardCapS && keptTurns.length > 1) {
    const gapCount = keptTurns.length - 1;
    const neededGapS = hardCapS - speechS;
    const targetGapMs = Math.floor((neededGapS * 1000) / gapCount);
    gapMs = Math.max(minGapMs, Math.min(gapMs, targetGapMs));
    ({ speechS, totalS } = sumDuration(keptTurns, gapMs));
  }

  let atempo = 1;
  if (totalS > hardCapS) {
    const totalGapS = keptTurns.length > 1 ? ((keptTurns.length - 1) * gapMs) / 1000 : 0;
    const availableSpeechBudgetS = hardCapS - totalGapS;
    if (availableSpeechBudgetS <= 0) {
      throw new DialogueScriptError("duration_fit_exceeded", "Timeline exceeds hardCapS even after dropping optional pairs");
    }
    const rawAtempo = speechS / availableSpeechBudgetS;
    if (rawAtempo > maxAtempo) {
      throw new DialogueScriptError(
        "duration_fit_exceeded",
        `Required atempo ${rawAtempo.toFixed(3)} exceeds maximum allowed ${maxAtempo}`,
      );
    }
    atempo = Math.min(maxAtempo, Math.ceil(rawAtempo * 10000) / 10000);
    totalS = Number((speechS / atempo + totalGapS).toFixed(4));
  }

  return {
    keptTurns,
    droppedPairIndices: droppedPairIndices.sort((a, b) => a - b),
    turnGapMs: gapMs,
    atempo,
    speechDurationS: Number(speechS.toFixed(4)),
    totalDurationS: totalS,
  };
}
