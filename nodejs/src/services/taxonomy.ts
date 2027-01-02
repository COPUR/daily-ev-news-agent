import { parseJson } from "../utils/json.js";

export type TrendGroupId =
  | "nvidia_physical_ai"
  | "tesla_fsd"
  | "openai_agentic"
  | "ev_energy_sdv"
  | "general";

export interface TrendPackDefinition {
  id: string;
  groupId: TrendGroupId;
  groupLabel: string;
  label: string;
  keywords: string[];
}

export interface SourceSignalConfig {
  includeKeywords: string[];
  excludeKeywords: string[];
  termPacks: string[];
  minSignalScore: number;
}

export interface PackHit {
  packId: string;
  groupId: TrendGroupId;
  groupLabel: string;
  label: string;
  matchCount: number;
  matchedTerms: string[];
}

export interface SignalEvaluation {
  signalScore: number;
  jargonScore: number;
  trendPack: string | null;
  is2026Trend: boolean;
  accepted: boolean;
  skipReason: string | null;
  includeHits: string[];
  excludeHits: string[];
  jargonHits: string[];
  packHits: PackHit[];
  selectedTermPacks: string[];
  minSignalScore: number;
  signals: Record<string, unknown>;
}

const DEFAULT_MIN_SIGNAL_SCORE = 0;
const DEFAULT_MAX_SIGNAL_SCORE = 25;

const TREND_PACKS: TrendPackDefinition[] = [
  {
    id: "nvidia_cot_trajectories",
    groupId: "nvidia_physical_ai",
    groupLabel: "NVIDIA/Physical AI",
    label: "CoT Trajectories",
    keywords: [
      "cot trajectories",
      "chain of thought trajectories",
      "reasoning trajectories",
      "trajectory reasoning",
      "trajectory rollout",
    ],
  },
  {
    id: "nvidia_vla",
    groupId: "nvidia_physical_ai",
    groupLabel: "NVIDIA/Physical AI",
    label: "VLA",
    keywords: [
      "vla",
      "vision language action",
      "vision-language-action",
      "vla policy",
      "vla model",
      "world foundation model",
      "world model",
      "cosmos world",
      "nvidia cosmos",
      "sensor to actuator",
      "sensor-to-actuator",
      "embodied ai foundation",
      "gaia-2",
    ],
  },
  {
    id: "nvidia_extreme_co_design",
    groupId: "nvidia_physical_ai",
    groupLabel: "NVIDIA/Physical AI",
    label: "Extreme Co-Design",
    keywords: [
      "extreme co-design",
      "extreme co design",
      "hardware software co-design",
      "system co-design",
      "co-design loop",
      "drive thor",
    ],
  },
  {
    id: "nvidia_teacher_to_edge_distillation",
    groupId: "nvidia_physical_ai",
    groupLabel: "NVIDIA/Physical AI",
    label: "Teacher-to-Edge Distillation",
    keywords: [
      "teacher-to-edge distillation",
      "teacher to edge distillation",
      "edge distillation",
      "teacher student edge",
      "distilled edge model",
      "distilled edge perception",
      "nvidia halos",
      "drive os",
    ],
  },
  {
    id: "nvidia_rubin",
    groupId: "nvidia_physical_ai",
    groupLabel: "NVIDIA/Physical AI",
    label: "Rubin",
    keywords: [
      "nvidia rubin",
      "rubin platform",
      "rubin architecture",
      "rubin gpu",
      "rubin",
    ],
  },
  {
    id: "nvidia_alpamayo",
    groupId: "nvidia_physical_ai",
    groupLabel: "NVIDIA/Physical AI",
    label: "Alpamayo",
    keywords: [
      "alpamayo",
      "nvidia alpamayo",
      "project alpamayo",
    ],
  },
  {
    id: "tesla_actually_smart_summon",
    groupId: "tesla_fsd",
    groupLabel: "Tesla/FSD",
    label: "Actually Smart Summon",
    keywords: [
      "actually smart summon",
      "smart summon",
      "reverse smart summon",
      "ass feature",
      "summon behavior",
      "parking lot summon",
      "banish",
      "autonomous parking",
      "autopark",
    ],
  },
  {
    id: "tesla_supervised_vs_unsupervised_l4",
    groupId: "tesla_fsd",
    groupLabel: "Tesla/FSD",
    label: "Supervised vs Unsupervised L4",
    keywords: [
      "supervised vs unsupervised l4",
      "unsupervised l4",
      "supervised l4",
      "level 4 supervision",
      "l4 autonomy",
      "unsupervised fsd",
      "supervised fsd",
      "cybercab",
      "robotaxi validation",
      "driverless cybercab",
    ],
  },
  {
    id: "tesla_end_to_end_neural_pillars",
    groupId: "tesla_fsd",
    groupLabel: "Tesla/FSD",
    label: "End-to-End Neural Pillars",
    keywords: [
      "end-to-end neural pillars",
      "end to end neural pillars",
      "end-to-end neural",
      "e2e neural stack",
      "neural planner",
      "neural controller",
      "fsd v13",
      "fsd v14",
      "highway end-to-end",
    ],
  },
  {
    id: "tesla_zero_intervention_commute",
    groupId: "tesla_fsd",
    groupLabel: "Tesla/FSD",
    label: "Zero-Intervention Commute",
    keywords: [
      "zero-intervention commute",
      "zero intervention commute",
      "intervention-free commute",
      "zero intervention drive",
      "miles per disengagement",
      "critical disengagement",
      "disengagement rate",
      "miles between interventions",
    ],
  },
  {
    id: "openai_long_horizon_tasks",
    groupId: "openai_agentic",
    groupLabel: "OpenAI/Agentic",
    label: "Long-Horizon Tasks",
    keywords: [
      "long-horizon tasks",
      "long horizon tasks",
      "long horizon planning",
      "multi-step horizon",
      "multi-hour task",
      "multi-hour engineering",
      "asynchronous research agents",
      "tool-use trajectories",
      "deep research",
    ],
  },
  {
    id: "openai_agentic_security",
    groupId: "openai_agentic",
    groupLabel: "OpenAI/Agentic",
    label: "Agentic Security",
    keywords: [
      "agentic security",
      "agent security",
      "agent safety controls",
      "tool abuse mitigation",
      "sandboxed agents",
      "computer-using agents",
      "computer use",
      "prompt injection",
      "privilege boundaries",
    ],
  },
  {
    id: "openai_codex_spark",
    groupId: "openai_agentic",
    groupLabel: "OpenAI/Agentic",
    label: "Codex-Spark",
    keywords: [
      "codex-spark",
      "codex spark",
      "spark codex",
      "codex coding agent",
    ],
  },
  {
    id: "openai_stateful_memory_compaction",
    groupId: "openai_agentic",
    groupLabel: "OpenAI/Agentic",
    label: "Stateful Memory Compaction",
    keywords: [
      "stateful memory compaction",
      "memory compaction",
      "stateful memory",
      "context compaction",
      "memory summarization loop",
    ],
  },
  {
    id: "ev_battery_cell_chemistry",
    groupId: "ev_energy_sdv",
    groupLabel: "EV/Battery & SDV",
    label: "Battery Cell Chemistry & BESS",
    keywords: [
      "lfp battery",
      "lfp enclosures",
      "solid-state battery",
      "800v fast-charging",
      "4c charging",
      "5c charging",
      "cell chemistry",
      "utility bess",
      "grid battery storage",
      "thermal runaway diagnostics",
      "shenxing",
    ],
  },
  {
    id: "ev_megawatt_charging_grid",
    groupId: "ev_energy_sdv",
    groupLabel: "EV/Battery & SDV",
    label: "Megawatt Charging & Grid",
    keywords: [
      "megawatt charging",
      "megawatt flash charging",
      "1000kw",
      "ultra-fast dc charging",
      "liquid-cooled dispensers",
      "nacs corridor",
      "v2g bidirectional",
    ],
  },
  {
    id: "sdv_zonal_ota_software",
    groupId: "ev_energy_sdv",
    groupLabel: "EV/Battery & SDV",
    label: "SDV Zonal & OTA Software",
    keywords: [
      "software-defined vehicle",
      "zonal architecture",
      "ota vehicle software",
      "over-the-air updates",
      "automotive middleware",
      "sdv consolidation",
    ],
  },
  {
    id: "general_simulate_then_procure",
    groupId: "general",
    groupLabel: "General",
    label: "Simulate-then-Procure",
    keywords: [
      "simulate-then-procure",
      "simulate then procure",
      "simulation-first procurement",
      "digital twin procurement",
    ],
  },
  {
    id: "general_it_ot_convergence",
    groupId: "general",
    groupLabel: "General",
    label: "IT/OT Convergence",
    keywords: [
      "it/ot convergence",
      "it ot convergence",
      "it-ot convergence",
      "industrial it ot",
      "ot it integration",
    ],
  },
  {
    id: "general_cyber_physical_nervous_system",
    groupId: "general",
    groupLabel: "General",
    label: "Cyber-Physical Nervous System",
    keywords: [
      "cyber-physical nervous system",
      "cyber physical nervous system",
      "cps nervous system",
      "cyber physical control loop",
    ],
  },
];

const JARGON_WEIGHTS: Array<[string, number]> = [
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

const PACK_BY_ID = new Map(TREND_PACKS.map((pack) => [pack.id, pack]));

const PACK_LOOKUP = new Map<string, string>(
  TREND_PACKS.flatMap((pack) => {
    const labels = [
      pack.id,
      pack.label,
      `${pack.groupLabel}/${pack.label}`,
      `${pack.groupLabel}:${pack.label}`,
    ];
    return labels.map((item) => [normalizeToken(item), pack.id] as const);
  }),
);

function normalizeToken(value: string): string {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tokenPattern(value: string): string {
  const tokens = normalizeToken(value).match(/[a-z0-9]+/g) ?? [];
  if (!tokens.length) return "";
  return tokens.map((token) => escapeRegex(token)).join("[\\s\\-_/]*");
}

function countMatches(haystack: string, probe: string): number {
  const pattern = tokenPattern(probe);
  if (!pattern) return 0;
  const regex = new RegExp(`\\b${pattern}\\b`, "gi");
  const matches = haystack.match(regex);
  return matches ? matches.length : 0;
}

function parseStringArray(value: unknown): string[] {
  const rawItems = Array.isArray(value)
    ? value.map((item) => String(item || "").trim()).filter(Boolean)
    : (() => {
        const raw = String(value || "").trim();
        return raw ? raw.split(",").map((item) => item.trim()).filter(Boolean) : [];
      })();
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const item of rawItems) {
    const key = normalizeToken(item);
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(item);
    }
  }
  return deduped;
}

export function listTrendPacks() {
  const groups = new Map<TrendGroupId, { id: TrendGroupId; label: string; packs: TrendPackDefinition[] }>();
  for (const pack of TREND_PACKS) {
    if (!groups.has(pack.groupId)) {
      groups.set(pack.groupId, { id: pack.groupId, label: pack.groupLabel, packs: [] });
    }
    groups.get(pack.groupId)?.packs.push(pack);
  }
  return [...groups.values()].map((group) => ({
    id: group.id,
    label: group.label,
    packs: group.packs.map((pack) => ({
      id: pack.id,
      label: pack.label,
      keywords: [...pack.keywords],
    })),
  }));
}

export function resolveKnownTermPackId(rawValue: string): string | null {
  return PACK_LOOKUP.get(normalizeToken(rawValue)) ?? null;
}

function resolveTermPackIds(rawTermPacks: string[]): string[] {
  if (!rawTermPacks.length) {
    return TREND_PACKS.map((pack) => pack.id);
  }
  const seen = new Set<string>();
  for (const value of rawTermPacks) {
    const mapped = resolveKnownTermPackId(value);
    if (mapped) seen.add(mapped);
  }
  return [...seen];
}

export function parseSourceSignalConfig(
  sourceConfig: Record<string, unknown>,
  options?: { maxSignalScore?: number },
): SourceSignalConfig {
  const includeKeywords = parseStringArray(sourceConfig.includeKeywords);
  const excludeKeywords = parseStringArray(sourceConfig.excludeKeywords);
  const termPacksRaw = parseStringArray(sourceConfig.termPacks);
  const termPacks = resolveTermPackIds(termPacksRaw);
  const maxSignalScore =
    options?.maxSignalScore !== undefined && Number.isFinite(options.maxSignalScore) && options.maxSignalScore >= 1
      ? options.maxSignalScore
      : DEFAULT_MAX_SIGNAL_SCORE;
  const minSignalScoreRaw = Number(sourceConfig.minSignalScore ?? DEFAULT_MIN_SIGNAL_SCORE);
  const minSignalScore = Number.isFinite(minSignalScoreRaw)
    ? Math.min(maxSignalScore, Math.max(0, minSignalScoreRaw))
    : DEFAULT_MIN_SIGNAL_SCORE;

  return {
    includeKeywords,
    excludeKeywords,
    termPacks,
    minSignalScore,
  };
}

function detectUniqueHits(haystack: string, terms: string[]) {
  const hits: string[] = [];
  let totalMatches = 0;
  for (const term of terms) {
    const count = countMatches(haystack, term);
    if (count > 0) {
      hits.push(term);
      totalMatches += count;
    }
  }
  return { hits, totalMatches };
}

function buildCorpus(input: {
  title?: string;
  summary?: string | null;
  fullText?: string | null;
  url?: string;
  payload?: unknown;
}): string {
  const payloadText = typeof input.payload === "string"
    ? input.payload
    : input.payload && typeof input.payload === "object"
      ? JSON.stringify(input.payload)
      : "";
  return [
    input.title ?? "",
    input.summary ?? "",
    input.fullText ?? "",
    input.url ?? "",
    payloadText,
  ]
    .join(" ")
    .toLowerCase();
}

export function evaluate2026Signal(
  input: {
    title?: string;
    summary?: string | null;
    fullText?: string | null;
    url?: string;
    payload?: unknown;
  },
  sourceConfig: SourceSignalConfig,
  options?: {
    packKeywordOverrides?: Readonly<Record<string, readonly string[]>>;
  },
): SignalEvaluation {
  const corpus = buildCorpus(input);
  const selectedPacks = sourceConfig.termPacks
    .map((id) => PACK_BY_ID.get(id))
    .filter(Boolean) as TrendPackDefinition[];

  const include = detectUniqueHits(corpus, sourceConfig.includeKeywords);
  const exclude = detectUniqueHits(corpus, sourceConfig.excludeKeywords);
  const jargon = detectUniqueHits(corpus, JARGON_WEIGHTS.map(([term]) => term));

  const packHits: PackHit[] = [];
  for (const pack of selectedPacks) {
    const keywords = options?.packKeywordOverrides?.[pack.id] ?? pack.keywords;
    const matchedTerms: string[] = [];
    let matchCount = 0;
    for (const term of keywords) {
      const count = countMatches(corpus, term);
      if (count > 0) {
        matchedTerms.push(term);
        matchCount += count;
      }
    }
    if (matchCount > 0) {
      packHits.push({
        packId: pack.id,
        groupId: pack.groupId,
        groupLabel: pack.groupLabel,
        label: pack.label,
        matchCount,
        matchedTerms,
      });
    }
  }

  const jargonScoreRaw = JARGON_WEIGHTS.reduce((acc, [term, weight]) => {
    if (countMatches(corpus, term) > 0) {
      return acc + weight;
    }
    return acc;
  }, 0);
  const jargonScore = Number(Math.min(10, jargonScoreRaw + packHits.length * 0.35).toFixed(4));

  const packScore = packHits.reduce((acc, hit) => acc + hit.matchCount * 2.2, 0);
  const includeScore = include.totalMatches * 1.35;
  const excludePenalty = exclude.totalMatches * 6;
  const score = Number((packScore + includeScore + jargonScore * 0.6 - excludePenalty).toFixed(4));

  const sortedPackHits = [...packHits].sort((a, b) => {
    if (b.matchCount !== a.matchCount) return b.matchCount - a.matchCount;
    return a.packId.localeCompare(b.packId);
  });
  const trendPack = sortedPackHits[0]?.packId ?? null;
  const is2026Trend = packHits.length > 0;

  let skipReason: string | null = null;
  if (exclude.hits.length > 0) {
    skipReason = `exclude_keyword:${exclude.hits[0]}`;
  } else if (score < sourceConfig.minSignalScore) {
    skipReason = `signal_score_below_min:${score}<${sourceConfig.minSignalScore}`;
  }
  const accepted = !skipReason;

  const signals: Record<string, unknown> = {
    taxonomyVersion: "2026_reasoning_physical_ai_v1",
    sourceSignalConfig: {
      includeKeywords: sourceConfig.includeKeywords,
      excludeKeywords: sourceConfig.excludeKeywords,
      termPacks: sourceConfig.termPacks,
      minSignalScore: sourceConfig.minSignalScore,
    },
    score,
    jargonScore,
    trendPack,
    is2026Trend,
    accepted,
    skipReason,
    includeHits: include.hits,
    excludeHits: exclude.hits,
    jargonHits: jargon.hits,
    packHits: sortedPackHits.map((item) => ({
      packId: item.packId,
      groupId: item.groupId,
      groupLabel: item.groupLabel,
      label: item.label,
      matchCount: item.matchCount,
      matchedTerms: item.matchedTerms,
    })),
  };

  return {
    signalScore: score,
    jargonScore,
    trendPack,
    is2026Trend,
    accepted,
    skipReason,
    includeHits: include.hits,
    excludeHits: exclude.hits,
    jargonHits: jargon.hits,
    packHits: sortedPackHits,
    selectedTermPacks: sourceConfig.termPacks,
    minSignalScore: sourceConfig.minSignalScore,
    signals,
  };
}

export function signalConfigFromRawJson(rawConfigJson: string | null | undefined): SourceSignalConfig {
  const parsed = parseJson<Record<string, unknown>>(rawConfigJson, {});
  return parseSourceSignalConfig(parsed);
}
