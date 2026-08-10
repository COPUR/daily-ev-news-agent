import { ArticleStatus, Topic, type ArticleRecord } from "../domain/persistence.js";
import { ingestionWindowUtc, isWithinIngestionWindow } from "./newsDatePolicy.js";

const ENTITY_PRIORITY: Array<[string, RegExp, number]> = [
  ["Tesla", /\btesla\b/i, 30],
  ["Hypercars", /\bhypercars?\b/i, 27],
  ["NVIDIA", /\bnvidia\b/i, 24],
  ["Openpilot", /\bopen\s?pilot\b/i, 21],
  ["BYD", /\bbyd\b/i, 18],
];

const TOPIC_PRIORITY = new Map<Topic, number>([
  [Topic.AV, 15],
  [Topic.VEHICLE_SOFTWARE, 13],
  [Topic.BMS, 11],
  [Topic.BATTERY, 9],
  [Topic.SDV, 7],
  [Topic.EV, 5],
  [Topic.OTHER, 3],
]);

function articleText(article: ArticleRecord): string {
  const facts = article.extractedFacts ?? {};
  const entities = article.entities ?? {};
  return [
    article.title,
    article.summary ?? "",
    article.fullText ?? "",
    JSON.stringify(facts),
    JSON.stringify(entities),
  ]
    .join(" ")
    .toLowerCase();
}

function priorityScore(article: ArticleRecord): number {
  const text = articleText(article);
  for (const [, pattern, score] of ENTITY_PRIORITY) {
    if (pattern.test(text)) {
      return score;
    }
  }
  return TOPIC_PRIORITY.get(article.topic) ?? 3;
}

function recencyScore(publishedAt: Date | null): number {
  if (!publishedAt) {
    return 0;
  }
  const ageHours = Math.max(0, (Date.now() - publishedAt.getTime()) / 3_600_000);
  return 1 / (1 + ageHours / 12);
}

function factsRichness(article: ArticleRecord): number {
  const facts = (article.extractedFacts ?? {}) as { numbers?: unknown[]; who?: unknown[] };
  const numbers = Array.isArray(facts.numbers) ? facts.numbers.length : 0;
  const who = Array.isArray(facts.who) ? facts.who.length : 0;
  return Math.min(1, numbers * 0.1 + who * 0.08);
}

function trendBoost(article: ArticleRecord): number {
  const signals = article.signals ?? {};
  const jargonFromSignals = Number(signals.jargonScore ?? 0);
  const jargonScore = Number.isFinite(Number(article.jargonScore))
    ? Number(article.jargonScore)
    : Number.isFinite(jargonFromSignals)
      ? jargonFromSignals
      : 0;
  const normalizedJargon = Math.max(0, Math.min(jargonScore, 10));
  const trendPack = String(article.trendPack ?? signals.trendPack ?? "").trim();
  const isTrend = Boolean(article.is2026Trend ?? signals.is2026Trend ?? false);

  const jargonBoost = Math.min(2.2, normalizedJargon * 0.22);
  const trendFlagBoost = isTrend ? 1.6 : 0;
  const packBoost = trendPack ? 0.35 : 0;
  return trendFlagBoost + packBoost + jargonBoost;
}

const TITLE_STOP_WORDS = new Set([
  "a", "an", "and", "at", "by", "for", "from", "in", "is", "of", "on", "the", "to", "with",
  "bir", "bu", "da", "de", "icin", "ile", "ve",
]);

function normalizedTitleTokens(title: string): Set<string> {
  const normalized = String(title || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/(\d+(?:[.,]\d+)?)\s*k\b/g, (_match, value) => {
      const parsed = Number(String(value).replace(",", "."));
      return Number.isFinite(parsed) ? String(Math.round(parsed * 1000)) : String(value);
    })
    .replace(/(?<=\d),(?=\d{3}\b)/g, "")
    .replace(/[^a-z0-9]+/g, " ");

  return new Set(normalized
    .split(/\s+/)
    .filter((token) => token.length > 1 && !TITLE_STOP_WORDS.has(token)));
}

function jaccardSimilarity(left: Set<string>, right: Set<string>): number {
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const token of left) {
    if (right.has(token)) intersection += 1;
  }
  return intersection / (left.size + right.size - intersection);
}

function sharedPriorityEntity(left: string, right: string): boolean {
  return ENTITY_PRIORITY.some(([, pattern]) => {
    pattern.lastIndex = 0;
    const leftMatches = pattern.test(left);
    pattern.lastIndex = 0;
    return leftMatches && pattern.test(right);
  });
}

function isLikelySameEvent(left: ArticleRecord, right: ArticleRecord): boolean {
  const leftTokens = normalizedTitleTokens(left.title);
  const rightTokens = normalizedTitleTokens(right.title);
  const similarity = jaccardSimilarity(leftTokens, rightTokens);
  if (similarity >= 0.72) return true;

  const leftNumbers = new Set([...leftTokens].filter((token) => /^\d+$/.test(token)));
  const sharesNumber = [...rightTokens].some((token) => leftNumbers.has(token));
  return similarity >= 0.38
    && sharesNumber
    && sharedPriorityEntity(left.title, right.title);
}

export function scoreArticle(article: ArticleRecord, clusterSize: number): number {
  const priority = priorityScore(article);
  const recency = recencyScore(article.publishedAt ?? null);
  const facts = factsRichness(article);
  const impact = Math.min(1, Math.log1p(Math.max(1, clusterSize)) / 1.2);
  const trend = trendBoost(article);

  let score = priority + recency * 0.5 + facts * 0.3 + impact * 0.2 + trend;
  if (article.status === ArticleStatus.ignored) {
    score -= 1;
  }
  return Number(score.toFixed(6));
}

export function selectTopArticles(
  articles: ArticleRecord[],
  clusterSizes: Map<string, number>,
  minItems: number,
  maxItems: number,
  desiredItems: number,
  options?: { lookbackDays?: number; now?: Date },
): ArticleRecord[] {
  const now = options?.now ?? new Date();
  const lookbackRaw = Number(options?.lookbackDays ?? 3);
  const lookbackDays = Number.isFinite(lookbackRaw) ? Math.max(0, Math.floor(lookbackRaw)) : 3;
  const window = ingestionWindowUtc(now, lookbackDays);

  const eligible = articles.filter((article) => {
    if (article.status !== ArticleStatus.new && article.status !== ArticleStatus.selected) {
      return false;
    }
    if (!article.publishedAt) {
      return false;
    }
    if (!isWithinIngestionWindow(article.publishedAt, window)) {
      return false;
    }
    return true;
  });

  eligible.sort((a, b) => {
    const scoreA = scoreArticle(a, clusterSizes.get(a.id) ?? 1);
    const scoreB = scoreArticle(b, clusterSizes.get(b.id) ?? 1);
    return scoreB - scoreA;
  });

  const cap = Math.max(minItems, Math.min(desiredItems, maxItems));
  const selected: ArticleRecord[] = [];
  for (const candidate of eligible) {
    if (selected.some((article) => isLikelySameEvent(candidate, article))) continue;
    selected.push(candidate);
    if (selected.length >= cap) break;
  }
  return selected;
}
