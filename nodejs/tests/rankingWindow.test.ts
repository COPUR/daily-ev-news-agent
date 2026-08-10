import { ArticleStatus, Topic, type ArticleRecord as Article } from "../src/domain/persistence.js";
import { describe, expect, it } from "vitest";
import { selectTopArticles } from "../src/services/ranking.js";

function makeArticle(value: number, publishedAt: Date | null, title: string): Article {
  const now = new Date("2026-02-17T12:00:00Z");
  const id = value.toString(16).padStart(24, "0");
  return {
    id,
    sourceId: "000000000000000000000010",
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
    tags: [],
    entities: {},
    topic: Topic.EV,
    sentiment: null,
    simhashValue: null,
    contentFingerprint: null,
    embedding: null,
    status: ArticleStatus.new,
    clusterId: null,
    relevanceScore: null,
    signals: null,
    jargonScore: null,
    trendPack: null,
    is2026Trend: false,
    extractedFacts: {},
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

    const clusterSizes = new Map<string, number>(articles.map((article) => [article.id, 1]));
    const selected = selectTopArticles(articles, clusterSizes, 1, 10, 10, { lookbackDays: 3, now });
    const selectedIds = new Set(selected.map((article) => article.id));

    expect(selectedIds.has("000000000000000000000001")).toBe(true);
    expect(selectedIds.has("000000000000000000000002")).toBe(true);
    expect(selectedIds.has("000000000000000000000003")).toBe(false);
    expect(selectedIds.has("000000000000000000000004")).toBe(false);
    expect(selectedIds.has("000000000000000000000005")).toBe(false);
  });

  it("keeps one representative when separate clusters describe the same event", () => {
    const now = new Date("2026-02-17T12:00:00Z");
    const first = makeArticle(
      11,
      new Date("2026-02-17T10:00:00Z"),
      "Tesla FSD completes 25,000 miles without driver intervention",
    );
    const duplicate = makeArticle(
      12,
      new Date("2026-02-17T09:30:00Z"),
      "Tesla owner reaches 25K miles on FSD with zero intervention",
    );
    const distinct = makeArticle(
      13,
      new Date("2026-02-17T09:00:00Z"),
      "CATL starts production of a new grid battery cell",
    );
    const clusterSizes = new Map<string, number>([
      [first.id, 1],
      [duplicate.id, 1],
      [distinct.id, 1],
    ]);

    const selected = selectTopArticles([first, duplicate, distinct], clusterSizes, 1, 3, 3, {
      lookbackDays: 3,
      now,
    });

    expect(selected).toHaveLength(2);
    expect(selected.some((article) => article.id === distinct.id)).toBe(true);
    expect(selected.filter((article) => article.id === first.id || article.id === duplicate.id)).toHaveLength(1);
  });
});
