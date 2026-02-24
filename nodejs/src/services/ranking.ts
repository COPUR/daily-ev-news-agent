import { ArticleStatus, Topic, type Article } from "@prisma/client";
import { parseJson } from "../utils/json.js";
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

function articleText(article: Article): string {
  const facts = parseJson<Record<string, unknown>>(article.extractedFactsJson, {});
  const entities = parseJson<Record<string, unknown>>(article.entitiesJson, {});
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

function priorityScore(article: Article): number {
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

function factsRichness(article: Article): number {
  const facts = parseJson<{ numbers?: unknown[]; who?: unknown[] }>(article.extractedFactsJson, {});
  const numbers = Array.isArray(facts.numbers) ? facts.numbers.length : 0;
  const who = Array.isArray(facts.who) ? facts.who.length : 0;
  return Math.min(1, numbers * 0.1 + who * 0.08);
}

function trendBoost(article: Article): number {
  const signals = parseJson<Record<string, unknown>>(article.signalsJson, {});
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

export function scoreArticle(article: Article, clusterSize: number): number {
  const priority = priorityScore(article);
  const recency = recencyScore(article.publishedAt);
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
  articles: Article[],
  clusterSizes: Map<number, number>,
  minItems: number,
  maxItems: number,
  desiredItems: number,
  options?: { lookbackDays?: number; now?: Date },
): Article[] {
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
  return eligible.slice(0, cap);
}
