/** Allowed editorial emotions for 5N1K dialogue scripts (ADR-0026). */
export const EMOTIONS_AVAILABLE = [
  "heyecan",
  "müjde",
  "merak",
  "güven",
  "aciliyet",
  "nötr",
] as const;

export type ToneEmotion = (typeof EMOTIONS_AVAILABLE)[number];

export interface EditorialToneSettings {
  emotions_available: string[];
  emotions_selected: string[];
  intensity: number;
  facts_override_tone: boolean;
  tts_style_hint?: string;
}

export type EditorialToneErrorCode = "invalid_tone_config" | "fact_gate_violation";

/** Domain error raised on invalid tone configuration or fact-gate mismatch. */
export class EditorialToneError extends Error {
  readonly statusCode = 400;
  readonly code: EditorialToneErrorCode;

  constructor(code: EditorialToneErrorCode, message: string) {
    super(message);
    this.name = "EditorialToneError";
    this.code = code;
  }
}

const ALLOWED_SET = new Set<string>(EMOTIONS_AVAILABLE);

const TURKISH_MONTHS =
  "(?:ocak|şubat|mart|nisan|mayıs|haziran|temmuz|ağustos|eylül|ekim|kasım|aralık)";
const TR_TEXT_DATE_RE = new RegExp(`\\b(\\d{1,2})\\s+(${TURKISH_MONTHS})(?:\\s+(\\d{4}))?\\b`, "gi");
const ISO_OR_DOT_DATE_RE = /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}\.\d{4})\b/g;
const PERCENT_RE = /(?:%\s*(\d+(?:[.,]\d+)?)|(\d+(?:[.,]\d+)?)\s*%|yüzde\s+(\d+(?:[.,]\d+)?))/gi;
const NUMBER_RE = /\b\d+(?:[.,]\d+)?\b/g;

/** Parses CSV or string[] emotion selections cleanly in Turkish-safe lowercase without duplicates. */
export function parseSelectedEmotions(raw: string | readonly string[]): ToneEmotion[] {
  const tokens = Array.isArray(raw)
    ? raw.map((item) => String(item ?? ""))
    : String(raw ?? "").split(",");

  const seen = new Set<ToneEmotion>();
  const result: ToneEmotion[] = [];
  for (const token of tokens) {
    const clean = token.trim().toLocaleLowerCase("tr-TR");
    if (!clean) continue;
    if (!ALLOWED_SET.has(clean)) {
      throw new EditorialToneError(
        "invalid_tone_config",
        `Unsupported tone emotion '${clean}'. Allowed: ${EMOTIONS_AVAILABLE.join(", ")}`,
      );
    }
    const emotion = clean as ToneEmotion;
    if (!seen.has(emotion)) {
      seen.add(emotion);
      result.push(emotion);
    }
  }
  if (result.length === 0) {
    throw new EditorialToneError("invalid_tone_config", "At least one tone emotion must be selected");
  }
  return result;
}

/** Validates editorial.config.tone settings including intensity bounds and facts_override_tone=true. */
export function validateEditorialToneSettings(raw: Partial<EditorialToneSettings> | undefined): EditorialToneSettings {
  if (!raw || typeof raw !== "object") {
    throw new EditorialToneError("invalid_tone_config", "Missing editorial.config.tone settings");
  }
  const available = Array.isArray(raw.emotions_available) && raw.emotions_available.length > 0
    ? parseSelectedEmotions(raw.emotions_available)
    : [...EMOTIONS_AVAILABLE];

  const selected = parseSelectedEmotions(raw.emotions_selected ?? []);
  const availableSet = new Set<string>(available);
  for (const emotion of selected) {
    if (!availableSet.has(emotion)) {
      throw new EditorialToneError(
        "invalid_tone_config",
        `Selected emotion '${emotion}' is not in emotions_available`,
      );
    }
  }

  const intensity = Number(raw.intensity);
  if (!Number.isFinite(intensity) || intensity < 0 || intensity > 1) {
    throw new EditorialToneError("invalid_tone_config", "editorial.config.tone.intensity must be between 0 and 1");
  }

  if (raw.facts_override_tone !== true) {
    throw new EditorialToneError(
      "invalid_tone_config",
      "editorial.config.tone.facts_override_tone must remain true so tone never alters facts",
    );
  }

  const styleHint = typeof raw.tts_style_hint === "string" ? raw.tts_style_hint.trim() : "";
  return {
    emotions_available: available,
    emotions_selected: selected,
    intensity: Number(intensity.toFixed(2)),
    facts_override_tone: true,
    ...(styleHint ? { tts_style_hint: styleHint } : {}),
  };
}

/** Builds the Turkish editorial tone instruction block injected into script_dialogue prompts. */
export function buildDialogueScriptTonePrompt(
  tone: EditorialToneSettings,
  options: { ttsStylePrefix?: boolean } = {},
): string {
  const validated = validateEditorialToneSettings(tone);
  const parts = [
    `Editoryal ton duyguları: ${validated.emotions_selected.join(", ")} (yoğunluk: ${validated.intensity}).`,
    "KURAL (facts_override_tone=true): Kaynaklardaki tüm sayılar, yüzdeler, tarihler ve doğrulanmış olgular değiştirilmeden korunur.",
  ];
  if (options.ttsStylePrefix && validated.tts_style_hint) {
    parts.push(`Ses stili ipucu: (${validated.tts_style_hint})`);
  }
  return parts.join(" ");
}

function normalizeDecimal(raw: string): string {
  return raw.trim().replace(",", ".");
}

/** Extracts canonical date, percentage, and numeric fact tokens from text. */
export function extractFactTokens(text: string): { dates: string[]; percentages: string[]; numbers: string[] } {
  const dates: string[] = [];
  const percentages: string[] = [];
  const numbers: string[] = [];

  let masked = String(text ?? "");
  masked = masked.replace(TR_TEXT_DATE_RE, (full, day: string, month: string, year?: string) => {
    const norm = `${Number.parseInt(day, 10)} ${month.toLocaleLowerCase("tr-TR")}${year ? ` ${year}` : ""}`;
    dates.push(norm);
    return " ";
  });
  masked = masked.replace(ISO_OR_DOT_DATE_RE, (full) => {
    dates.push(full.trim());
    return " ";
  });
  masked = masked.replace(PERCENT_RE, (_full, g1?: string, g2?: string, g3?: string) => {
    const num = normalizeDecimal(g1 || g2 || g3 || "");
    if (num) percentages.push(`${num}%`);
    return " ";
  });
  for (const match of masked.matchAll(NUMBER_RE)) {
    numbers.push(normalizeDecimal(match[0]));
  }

  return {
    dates: [...new Set(dates)].sort(),
    percentages: [...new Set(percentages)].sort(),
    numbers: [...new Set(numbers)].sort(),
  };
}

/**
 * Verifies every date, percentage, and number in `scriptText` matches the source texts.
 * Throws `EditorialToneError("fact_gate_violation", ...)` if source facts are dropped, altered, or invented.
 */
export function verifyTonePreservesFacts(sources: readonly string[], scriptText: string): void {
  const sourceCombined = sources.map((s) => String(s ?? "")).join("\n");
  const sourceFacts = extractFactTokens(sourceCombined);
  const scriptFacts = extractFactTokens(scriptText);

  const srcDateSet = new Set(sourceFacts.dates);
  const scrDateSet = new Set(scriptFacts.dates);
  const missingDates = sourceFacts.dates.filter((d) => !scrDateSet.has(d));
  const extraDates = scriptFacts.dates.filter((d) => !srcDateSet.has(d));

  const srcPctSet = new Set(sourceFacts.percentages);
  const scrPctSet = new Set(scriptFacts.percentages);
  const missingPcts = sourceFacts.percentages.filter((p) => !scrPctSet.has(p));
  const extraPcts = scriptFacts.percentages.filter((p) => !srcPctSet.has(p));

  const srcNumSet = new Set(sourceFacts.numbers);
  const scrNumSet = new Set(scriptFacts.numbers);
  const missingNums = sourceFacts.numbers.filter((n) => !scrNumSet.has(n));
  const extraNums = scriptFacts.numbers.filter((n) => !srcNumSet.has(n));

  const issues: string[] = [];
  if (missingDates.length) issues.push(`missing source date(s): ${missingDates.join(", ")}`);
  if (extraDates.length) issues.push(`altered/ungrounded date(s): ${extraDates.join(", ")}`);
  if (missingPcts.length) issues.push(`missing source percentage(s): ${missingPcts.join(", ")}`);
  if (extraPcts.length) issues.push(`altered/ungrounded percentage(s): ${extraPcts.join(", ")}`);
  if (missingNums.length) issues.push(`missing source number(s): ${missingNums.join(", ")}`);
  if (extraNums.length) issues.push(`altered/ungrounded number(s): ${extraNums.join(", ")}`);

  if (issues.length > 0) {
    throw new EditorialToneError("fact_gate_violation", `Fact gate failed: ${issues.join("; ")}`);
  }
}
