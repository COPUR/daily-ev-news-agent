import { ArticleStatus, Topic, type ArticleRecord as Article } from "../src/domain/persistence.js";
import { describe, expect, it } from "vitest";
import { scoreArticle } from "../src/services/ranking.js";

function makeArticle(overrides: Partial<Article>): Article {
  const now = new Date("2026-02-17T10:00:00Z");
  return {
    id: "000000000000000000000001",
    sourceId: "000000000000000000000010",
    rawItemId: null,
    title: "Generic EV update",
    url: "https://example.com/a",
    normalizedUrl: "https://example.com/a",
    canonicalDomain: "example.com",
    publishedAt: now,
    author: null,
    summary: "Generic summary",
    fullText: "Generic summary",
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
    ...overrides,
  };
}

describe("ranking trend boost", () => {
  it("boosts trend articles when other factors are equal", () => {
    const base = makeArticle({});
    const trend = makeArticle({
      id: "000000000000000000000002",
      jargonScore: 6.5,
      is2026Trend: true,
      trendPack: "openai_agentic_security",
      signals: { jargonScore: 6.5, is2026Trend: true, trendPack: "openai_agentic_security" },
    });

    const baseScore = scoreArticle(base, 1);
    const trendScore = scoreArticle(trend, 1);
    expect(trendScore).toBeGreaterThan(baseScore);
  });

  it("preserves existing entity/topic priority as dominant signal", () => {
    const tesla = makeArticle({
      id: "000000000000000000000003",
      title: "Tesla roadmap update",
      summary: "Tesla details autonomy and software roadmap.",
      topic: Topic.EV,
    });
    const genericTrend = makeArticle({
      id: "000000000000000000000004",
      title: "Factory update",
      summary: "Cyber-physical nervous system and IT/OT convergence announced.",
      topic: Topic.OTHER,
      jargonScore: 8,
      is2026Trend: true,
      trendPack: "general_cyber_physical_nervous_system",
      signals: { jargonScore: 8, is2026Trend: true, trendPack: "general_cyber_physical_nervous_system" },
    });

    const teslaScore = scoreArticle(tesla, 1);
    const trendScore = scoreArticle(genericTrend, 1);
    expect(teslaScore).toBeGreaterThan(trendScore);
  });
});
