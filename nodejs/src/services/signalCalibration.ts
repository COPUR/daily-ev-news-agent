import type { Topic } from "../domain/persistence.js";
import type { NewsSourceDefinition } from "./newsSources/catalog.js";
import {
  evaluate2026Signal,
  listTrendPacks,
  parseSourceSignalConfig,
  resolveKnownTermPackId,
  type SourceSignalConfig,
} from "./taxonomy.js";

export const SIGNAL_CALIBRATION_LIMITS = {
  minSignalScore: 0,
  maxSignalScore: 25,
  maxKeywordsPerList: 120,
  maxKeywordLength: 160,
} as const;

export type SignalCalibrationErrorCode =
  | "INVALID_SIGNAL_CONFIG"
  | "UNKNOWN_TERM_PACK"
  | "INVALID_SIGNAL_THRESHOLD"
  | "CONFLICTING_SIGNAL_KEYWORDS"
  | "KEYWORD_LIST_TOO_LARGE"
  | "INVALID_SIGNAL_KEYWORD";

export class SignalCalibrationError extends Error {
  readonly code: SignalCalibrationErrorCode;
  readonly statusCode: number;

  constructor(code: SignalCalibrationErrorCode, message: string, statusCode = 400) {
    super(message);
    this.name = "SignalCalibrationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface SignalCalibrationPolicy {
  maxSignalScore: number;
  strictValidation: boolean;
}

export interface SignalCalibrationFixtureCase {
  id: string;
  sourceName: string;
  title: string;
  summary?: string | null;
  fullText?: string | null;
  url?: string;
  expectedAccepted: boolean;
  expectedTopic: Topic | string;
  expectedTrendPack?: string | null;
  expectedSkipReasonPrefix?: string | null;
}

export interface SignalCalibrationFixtureSet {
  version: number;
  description?: string;
  cases: SignalCalibrationFixtureCase[];
}

export interface SignalCalibrationCaseOutcome {
  id: string;
  sourceName: string;
  expectedAccepted: boolean;
  actualAccepted: boolean;
  signalScore: number;
  minSignalScore: number;
  trendPack: string | null;
  skipReason: string | null;
  expectedTopic: string;
  predictedTopic: string;
  topicMatched: boolean;
}

export interface SignalCalibrationEvaluationReport {
  totalCases: number;
  positiveCases: number;
  negativeCases: number;
  truePositives: number;
  falseNegatives: number;
  trueNegatives: number;
  falsePositives: number;
  falseNegativeRate: number;
  falsePositiveRate: number;
  topicPrecision: number;
  outcomes: SignalCalibrationCaseOutcome[];
}

export interface BaselineSourceOverride {
  config: Record<string, unknown>;
  legacyKeywordsByPack?: Record<string, string[]>;
}

/**
 * Historical pre-DEN-13 (LOG-REL-002) source signal configurations and uncalibrated pack terms,
 * preserved solely as a deterministic benchmark so automated tests verify that calibrated
 * thresholds and term packs strictly reduce false-negative rate without degrading topic precision.
 */
export const SIGNAL_CALIBRATION_BASELINE_OVERRIDES: Readonly<Record<string, BaselineSourceOverride>> = Object.freeze({
  NotATeslaApp: {
    config: {
      includeKeywords: ["fsd", "autopilot", "summon", "intervention"],
      excludeKeywords: ["giveaway", "merch", "sponsored"],
      termPacks: [
        "tesla_actually_smart_summon",
        "tesla_supervised_vs_unsupervised_l4",
        "tesla_end_to_end_neural_pillars",
        "tesla_zero_intervention_commute",
      ],
      minSignalScore: 2.5,
    },
    legacyKeywordsByPack: {
      tesla_actually_smart_summon: [
        "actually smart summon",
        "smart summon",
        "ass feature",
        "summon behavior",
        "parking lot summon",
      ],
      tesla_supervised_vs_unsupervised_l4: [
        "supervised vs unsupervised l4",
        "unsupervised l4",
        "supervised l4",
        "level 4 supervision",
        "l4 autonomy",
      ],
      tesla_end_to_end_neural_pillars: [
        "end-to-end neural pillars",
        "end to end neural pillars",
        "end-to-end neural",
        "e2e neural stack",
        "neural planner",
      ],
      tesla_zero_intervention_commute: [
        "zero-intervention commute",
        "zero intervention commute",
        "intervention-free commute",
        "zero intervention drive",
      ],
    },
  },
  "Tesla Oracle": {
    config: {
      includeKeywords: ["fsd", "autonomy", "neural", "intervention"],
      excludeKeywords: ["giveaway", "accessory review", "sponsored"],
      termPacks: [
        "tesla_actually_smart_summon",
        "tesla_supervised_vs_unsupervised_l4",
        "tesla_end_to_end_neural_pillars",
        "tesla_zero_intervention_commute",
      ],
      minSignalScore: 2.5,
    },
    legacyKeywordsByPack: {
      tesla_supervised_vs_unsupervised_l4: [
        "supervised vs unsupervised l4",
        "unsupervised l4",
        "supervised l4",
        "level 4 supervision",
        "l4 autonomy",
      ],
    },
  },
  "(Not An) FSD Tracker": {
    config: {
      includeKeywords: ["fsd", "smart summon", "intervention", "end-to-end"],
      excludeKeywords: ["merch", "giveaway", "sponsored"],
      termPacks: [
        "tesla_actually_smart_summon",
        "tesla_supervised_vs_unsupervised_l4",
        "tesla_end_to_end_neural_pillars",
        "tesla_zero_intervention_commute",
      ],
      minSignalScore: 2.5,
    },
    legacyKeywordsByPack: {
      tesla_zero_intervention_commute: [
        "zero-intervention commute",
        "zero intervention commute",
        "intervention-free commute",
        "zero intervention drive",
      ],
    },
  },
  "NVIDIA Newsroom": {
    config: {
      includeKeywords: ["physical ai", "robotics", "autonomous systems"],
      excludeKeywords: ["gaming laptop", "geforce sale", "promotional"],
      termPacks: [
        "nvidia_cot_trajectories",
        "nvidia_vla",
        "nvidia_extreme_co_design",
        "nvidia_teacher_to_edge_distillation",
        "nvidia_rubin",
        "nvidia_alpamayo",
      ],
      minSignalScore: 2.5,
    },
    legacyKeywordsByPack: {
      nvidia_vla: ["vla", "vision language action", "vision-language-action", "vla policy", "vla model"],
      nvidia_extreme_co_design: [
        "extreme co-design",
        "extreme co design",
        "hardware software co-design",
        "system co-design",
        "co-design loop",
      ],
      nvidia_teacher_to_edge_distillation: [
        "teacher-to-edge distillation",
        "teacher to edge distillation",
        "edge distillation",
        "teacher student edge",
        "distilled edge model",
      ],
    },
  },
  "OpenAI Newsroom": {
    config: {
      includeKeywords: ["agentic", "reasoning", "memory", "codex"],
      excludeKeywords: ["careers", "press kit", "legal"],
      termPacks: [
        "openai_long_horizon_tasks",
        "openai_agentic_security",
        "openai_codex_spark",
        "openai_stateful_memory_compaction",
      ],
      minSignalScore: 2.5,
    },
    legacyKeywordsByPack: {
      openai_agentic_security: [
        "agentic security",
        "agent security",
        "agent safety controls",
        "tool abuse mitigation",
        "sandboxed agents",
      ],
    },
  },
  "OpenAI Research": {
    config: {
      includeKeywords: ["agentic", "long-horizon", "memory", "security"],
      excludeKeywords: ["careers", "policy", "legal"],
      termPacks: [
        "openai_long_horizon_tasks",
        "openai_agentic_security",
        "openai_codex_spark",
        "openai_stateful_memory_compaction",
      ],
      minSignalScore: 2.5,
    },
    legacyKeywordsByPack: {
      openai_long_horizon_tasks: [
        "long-horizon tasks",
        "long horizon tasks",
        "long horizon planning",
        "multi-step horizon",
        "multi-hour task",
      ],
    },
  },
});

export function resolveSignalCalibrationPolicyFromEnv(
  envSource: Record<string, string | undefined> = process.env,
): SignalCalibrationPolicy {
  const rawMax = String(envSource.DEN_SIGNAL_CALIBRATION_MAX_SCORE ?? "").trim();
  let maxSignalScore: number = SIGNAL_CALIBRATION_LIMITS.maxSignalScore;
  if (rawMax !== "") {
    const parsedMax = Number(rawMax);
    if (!Number.isFinite(parsedMax) || parsedMax < 1 || parsedMax > 100) {
      throw new SignalCalibrationError(
        "INVALID_SIGNAL_THRESHOLD",
        "DEN_SIGNAL_CALIBRATION_MAX_SCORE must be a finite number in [1, 100].",
      );
    }
    maxSignalScore = parsedMax;
  }

  const rawStrict = String(envSource.DEN_SIGNAL_CALIBRATION_STRICT ?? "").trim().toLowerCase();
  const strictValidation = rawStrict === ""
    ? true
    : !["0", "false", "no", "off"].includes(rawStrict);

  return {
    maxSignalScore,
    strictValidation,
  };
}

function normalizeKeywordList(
  rawValue: unknown,
  fieldName: "includeKeywords" | "excludeKeywords",
): string[] {
  if (rawValue === undefined || rawValue === null) return [];
  let items: string[];
  if (Array.isArray(rawValue)) {
    items = rawValue.map((item) => {
      if (typeof item !== "string" && typeof item !== "number") {
        throw new SignalCalibrationError(
          "INVALID_SIGNAL_KEYWORD",
          `${fieldName} entries must be strings.`,
        );
      }
      return String(item).trim();
    });
  } else if (typeof rawValue === "string") {
    items = rawValue.split(",").map((item) => item.trim());
  } else {
    throw new SignalCalibrationError(
      "INVALID_SIGNAL_KEYWORD",
      `${fieldName} must be an array of strings or comma-separated string.`,
    );
  }

  const filtered = items.filter(Boolean);
  if (filtered.length > SIGNAL_CALIBRATION_LIMITS.maxKeywordsPerList) {
    throw new SignalCalibrationError(
      "KEYWORD_LIST_TOO_LARGE",
      `${fieldName} exceeds maximum allowed count (${SIGNAL_CALIBRATION_LIMITS.maxKeywordsPerList}).`,
    );
  }

  const deduplicated: string[] = [];
  const seen = new Set<string>();
  for (const item of filtered) {
    if (item.length > SIGNAL_CALIBRATION_LIMITS.maxKeywordLength) {
      throw new SignalCalibrationError(
        "INVALID_SIGNAL_KEYWORD",
        `${fieldName} contains a keyword longer than ${SIGNAL_CALIBRATION_LIMITS.maxKeywordLength} characters.`,
      );
    }
    const normalized = item.toLowerCase().replace(/\s+/g, " ");
    if (!seen.has(normalized)) {
      seen.add(normalized);
      deduplicated.push(normalized);
    }
  }
  return deduplicated;
}

function parseRawTermPacks(rawValue: unknown): string[] {
  if (rawValue === undefined || rawValue === null) return [];
  if (Array.isArray(rawValue)) {
    return rawValue.map((item) => {
      if (typeof item !== "string") {
        throw new SignalCalibrationError(
          "UNKNOWN_TERM_PACK",
          "termPacks entries must be non-empty strings.",
        );
      }
      return item.trim();
    }).filter(Boolean);
  }
  if (typeof rawValue === "string") {
    return rawValue.split(",").map((item) => item.trim()).filter(Boolean);
  }
  throw new SignalCalibrationError(
    "UNKNOWN_TERM_PACK",
    "termPacks must be an array of pack identifiers or a comma-separated string.",
  );
}

/**
 * Validates and canonicalizes a source signal configuration (fail-closed on unknown term packs,
 * out-of-range thresholds, non-object inputs, or overlapping include/exclude keywords).
 * Idempotent: re-validating an already calibrated config returns an identical structure.
 */
export function validateAndCalibrateSourceSignalConfig(
  rawConfig: unknown,
  options?: {
    allowEmptyTermPacksAsAll?: boolean;
    envSource?: Record<string, string | undefined>;
  },
): SourceSignalConfig {
  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    throw new SignalCalibrationError(
      "INVALID_SIGNAL_CONFIG",
      "Source signal configuration must be a non-null JSON object.",
    );
  }

  const policy = resolveSignalCalibrationPolicyFromEnv(options?.envSource);
  const record = rawConfig as Record<string, unknown>;

  const includeKeywords = normalizeKeywordList(record.includeKeywords, "includeKeywords");
  const excludeKeywords = normalizeKeywordList(record.excludeKeywords, "excludeKeywords");

  const excludeSet = new Set(excludeKeywords);
  const conflict = includeKeywords.find((kw) => excludeSet.has(kw));
  if (conflict) {
    throw new SignalCalibrationError(
      "CONFLICTING_SIGNAL_KEYWORDS",
      `Conflicting signal keyword "${conflict}" appears in both includeKeywords and excludeKeywords.`,
    );
  }

  const rawPacks = parseRawTermPacks(record.termPacks);
  const allPackIds = listTrendPacks().flatMap((group) => group.packs.map((pack) => pack.id));
  let termPacks: string[];
  if (rawPacks.length === 0) {
    termPacks = options?.allowEmptyTermPacksAsAll === false ? [] : allPackIds;
  } else {
    const resolved: string[] = [];
    const seen = new Set<string>();
    for (const rawPack of rawPacks) {
      const packId = resolveKnownTermPackId(rawPack);
      if (!packId) {
        if (policy.strictValidation) {
          throw new SignalCalibrationError(
            "UNKNOWN_TERM_PACK",
            `Unknown signal term pack "${rawPack}".`,
          );
        }
        continue;
      }
      if (!seen.has(packId)) {
        seen.add(packId);
        resolved.push(packId);
      }
    }
    termPacks =
      resolved.length === 0 && !policy.strictValidation && options?.allowEmptyTermPacksAsAll !== false
        ? allPackIds
        : resolved;
  }

  let minSignalScore = 0;
  if (record.minSignalScore !== undefined && record.minSignalScore !== null && record.minSignalScore !== "") {
    if (typeof record.minSignalScore === "boolean") {
      throw new SignalCalibrationError(
        "INVALID_SIGNAL_THRESHOLD",
        "minSignalScore must be a finite number.",
      );
    }
    const parsedScore = Number(record.minSignalScore);
    if (
      !Number.isFinite(parsedScore)
      || parsedScore < SIGNAL_CALIBRATION_LIMITS.minSignalScore
      || parsedScore > policy.maxSignalScore
    ) {
      throw new SignalCalibrationError(
        "INVALID_SIGNAL_THRESHOLD",
        `minSignalScore must be between ${SIGNAL_CALIBRATION_LIMITS.minSignalScore} and ${policy.maxSignalScore}.`,
      );
    }
    minSignalScore = Number(parsedScore.toFixed(4));
  }

  return {
    includeKeywords,
    excludeKeywords,
    termPacks,
    minSignalScore,
  };
}

/**
 * Validates a full source config object and returns a shallow clone whose supplied
 * signal fields are replaced with canonical deduplicated values while leaving all
 * non-signal connector fields intact and without injecting omitted signal keys.
 */
export function canonicalizeSourceConfigWithSignalCalibration(
  rawConfig: unknown,
  options?: {
    envSource?: Record<string, string | undefined>;
  },
): Record<string, unknown> {
  const calibrated = validateAndCalibrateSourceSignalConfig(rawConfig, {
    allowEmptyTermPacksAsAll: false,
    envSource: options?.envSource,
  });
  const record = rawConfig as Record<string, unknown>;
  const canonical: Record<string, unknown> = { ...record };

  if ("includeKeywords" in record && record.includeKeywords !== undefined && record.includeKeywords !== null) {
    canonical.includeKeywords = calibrated.includeKeywords;
  }
  if ("excludeKeywords" in record && record.excludeKeywords !== undefined && record.excludeKeywords !== null) {
    canonical.excludeKeywords = calibrated.excludeKeywords;
  }
  if ("termPacks" in record && record.termPacks !== undefined && record.termPacks !== null) {
    canonical.termPacks = calibrated.termPacks;
  }
  if (
    "minSignalScore" in record
    && record.minSignalScore !== undefined
    && record.minSignalScore !== null
    && record.minSignalScore !== ""
  ) {
    canonical.minSignalScore = calibrated.minSignalScore;
  }

  return canonical;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function countLegacyMatches(haystack: string, probe: string): number {
  const tokens = probe.trim().toLowerCase().match(/[a-z0-9]+/g) ?? [];
  if (!tokens.length) return 0;
  const pattern = tokens.map((token) => escapeRegex(token)).join("[\\s\\-_/]*");
  const matches = haystack.match(new RegExp(`\\b${pattern}\\b`, "gi"));
  return matches ? matches.length : 0;
}

function evaluateLegacyBaselineCase(
  item: SignalCalibrationFixtureCase,
  override: BaselineSourceOverride,
) {
  const cfg = parseSourceSignalConfig(override.config);
  if (!override.legacyKeywordsByPack) {
    return evaluate2026Signal(
      {
        title: item.title,
        summary: item.summary,
        fullText: item.fullText,
        url: item.url,
      },
      cfg,
    );
  }

  const corpus = [item.title ?? "", item.summary ?? "", item.fullText ?? "", item.url ?? ""]
    .join(" ")
    .toLowerCase();

  let includeMatches = 0;
  for (const term of cfg.includeKeywords) {
    includeMatches += countLegacyMatches(corpus, term);
  }
  const excludeHits: string[] = [];
  let excludeMatches = 0;
  for (const term of cfg.excludeKeywords) {
    const c = countLegacyMatches(corpus, term);
    if (c > 0) {
      excludeHits.push(term);
      excludeMatches += c;
    }
  }

  const allCurrentPacks = new Map(
    listTrendPacks().flatMap((g) => g.packs.map((p) => [p.id, p.keywords] as const)),
  );

  let packMatchCount = 0;
  let matchedPackCount = 0;
  let topPackId: string | null = null;
  let topPackHits = 0;

  for (const packId of cfg.termPacks) {
    const keywords = override.legacyKeywordsByPack[packId] ?? allCurrentPacks.get(packId) ?? [];
    let countForPack = 0;
    for (const kw of keywords) {
      countForPack += countLegacyMatches(corpus, kw);
    }
    if (countForPack > 0) {
      matchedPackCount += 1;
      packMatchCount += countForPack;
      if (countForPack > topPackHits) {
        topPackHits = countForPack;
        topPackId = packId;
      }
    }
  }

  const legacyJargonWeights: Array<[string, number]> = [
    ["world model", 1.2],
    ["embodied ai", 1.2],
    ["physical ai", 1.4],
    ["vision language action", 1.8],
    ["end-to-end neural", 1.3],
    ["teacher student distillation", 1.0],
    ["policy rollout", 0.8],
    ["agentic workflow", 1.2],
    ["long horizon", 1.3],
    ["stateful memory", 1.1],
    ["it ot convergence", 1.1],
    ["cyber physical", 1.3],
  ];
  const jargonRaw = legacyJargonWeights.reduce(
    (acc, [term, weight]) => (countLegacyMatches(corpus, term) > 0 ? acc + weight : acc),
    0,
  );
  const jargonScore = Number(Math.min(10, jargonRaw + matchedPackCount * 0.35).toFixed(4));
  const score = Number(
    (packMatchCount * 2.2 + includeMatches * 1.35 + jargonScore * 0.6 - excludeMatches * 6).toFixed(4),
  );

  let skipReason: string | null = null;
  if (excludeHits.length > 0) {
    skipReason = `exclude_keyword:${excludeHits[0]}`;
  } else if (score < cfg.minSignalScore) {
    skipReason = `signal_score_below_min:${score}<${cfg.minSignalScore}`;
  }

  return {
    signalScore: score,
    minSignalScore: cfg.minSignalScore,
    trendPack: topPackId,
    accepted: !skipReason,
    skipReason,
  };
}

/**
 * Evaluates a fixture corpus against the calibrated source catalog (or pre-calibration baseline overrides)
 * to measure false-negative rate, false-positive rate, and topic classification precision.
 */
export function evaluateSignalCalibrationFixtures(args: {
  fixtures: SignalCalibrationFixtureSet;
  catalog: readonly NewsSourceDefinition[];
  classifyTopicFn: (title: string, summary?: string | null, fullText?: string | null) => Topic | string;
  useBaselineOverrides?: boolean;
  baselineOverrides?: Readonly<Record<string, BaselineSourceOverride>>;
}): SignalCalibrationEvaluationReport {
  const sourceByName = new Map(args.catalog.map((source) => [source.name, source]));
  const overrides = args.baselineOverrides ?? SIGNAL_CALIBRATION_BASELINE_OVERRIDES;

  let positiveCases = 0;
  let negativeCases = 0;
  let truePositives = 0;
  let falseNegatives = 0;
  let trueNegatives = 0;
  let falsePositives = 0;
  let acceptedTopicComparable = 0;
  let acceptedTopicMatches = 0;
  const outcomes: SignalCalibrationCaseOutcome[] = [];

  for (const item of args.fixtures.cases) {
    const source = sourceByName.get(item.sourceName);
    if (!source) {
      throw new SignalCalibrationError(
        "INVALID_SIGNAL_CONFIG",
        `Fixture "${item.id}" references unknown catalog source "${item.sourceName}".`,
      );
    }

    const baselineOverride = args.useBaselineOverrides ? overrides[item.sourceName] : undefined;
    const evaluated = baselineOverride
      ? evaluateLegacyBaselineCase(item, baselineOverride)
      : evaluate2026Signal(
          {
            title: item.title,
            summary: item.summary,
            fullText: item.fullText,
            url: item.url,
          },
          validateAndCalibrateSourceSignalConfig(source.config),
        );

    const predictedTopic = String(args.classifyTopicFn(item.title, item.summary, item.fullText));
    const expectedTopic = String(item.expectedTopic);
    const topicMatched = predictedTopic === expectedTopic;

    if (item.expectedAccepted) {
      positiveCases += 1;
      if (evaluated.accepted) {
        truePositives += 1;
      } else {
        falseNegatives += 1;
      }
    } else {
      negativeCases += 1;
      if (!evaluated.accepted) {
        trueNegatives += 1;
      } else {
        falsePositives += 1;
      }
    }

    if (evaluated.accepted) {
      acceptedTopicComparable += 1;
      if (topicMatched) {
        acceptedTopicMatches += 1;
      }
    }

    outcomes.push({
      id: item.id,
      sourceName: item.sourceName,
      expectedAccepted: item.expectedAccepted,
      actualAccepted: evaluated.accepted,
      signalScore: evaluated.signalScore,
      minSignalScore: evaluated.minSignalScore,
      trendPack: evaluated.trendPack,
      skipReason: evaluated.skipReason,
      expectedTopic,
      predictedTopic,
      topicMatched,
    });
  }

  const falseNegativeRate = positiveCases > 0 ? Number((falseNegatives / positiveCases).toFixed(4)) : 0;
  const falsePositiveRate = negativeCases > 0 ? Number((falsePositives / negativeCases).toFixed(4)) : 0;
  const topicPrecision = acceptedTopicComparable > 0
    ? Number((acceptedTopicMatches / acceptedTopicComparable).toFixed(4))
    : 1;

  return {
    totalCases: args.fixtures.cases.length,
    positiveCases,
    negativeCases,
    truePositives,
    falseNegatives,
    trueNegatives,
    falsePositives,
    falseNegativeRate,
    falsePositiveRate,
    topicPrecision,
    outcomes,
  };
}
