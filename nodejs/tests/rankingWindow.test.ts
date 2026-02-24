import { ArticleStatus, Topic, type Article } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { selectTopArticles } from "../src/services/ranking.js";

function makeArticle(id: number, publishedAt: Date | null, title: string): Article {
  const now = new Date("2026-02-17T12:00:00Z");
  return {
    id,
    sourceId: 1,
    rawItemId: null,
    title,
    url: `https://example.com/${id}`,
    normalizedUrl: `https://example.com/${id}`,
    canonicalDomain: "example.com",
    publishedAt,
    author: null,
    summary: title,
    fullText: title,
    language: "en",
    tagsJson: "[]",
    entitiesJson: "{}",
    topic: Topic.EV,
    sentiment: null,
    simhashValue: null,
    contentFingerprint: null,
    embedding: null,
    status: ArticleStatus.new,
    clusterId: null,
    relevanceScore: null,
    signalsJson: null,
    jargonScore: null,
    trendPack: null,
    is2026Trend: false,
    extractedFactsJson: "{}",
    createdAt: now,
    updatedAt: now,
  };
}

describe("ranking date window", () => {
  it("uses date-only UTC lookback window instead of 24-hour cutoff", () => {
    const now = new Date("2026-02-17T12:00:00Z");
    const articles = [
      makeArticle(1, new Date("2026-02-17T01:00:00Z"), "today"),
      makeArticle(2, new Date("2026-02-14T00:01:00Z"), "within 3-day lookback by date"),
      makeArticle(3, new Date("2026-02-13T23:59:59Z"), "too old by date"),
      makeArticle(4, new Date("2026-02-18T00:00:00Z"), "future date"),
      makeArticle(5, null, "unknown date"),
    ];

    const clusterSizes = new Map<number, number>(articles.map((article) => [article.id, 1]));
    const selected = selectTopArticles(articles, clusterSizes, 1, 10, 10, { lookbackDays: 3, now });
    const selectedIds = new Set(selected.map((article) => article.id));

    expect(selectedIds.has(1)).toBe(true);
    expect(selectedIds.has(2)).toBe(true);
    expect(selectedIds.has(3)).toBe(false);
    expect(selectedIds.has(4)).toBe(false);
    expect(selectedIds.has(5)).toBe(false);
  });
});
