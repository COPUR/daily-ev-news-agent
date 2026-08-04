import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DEDUP_DECISION_POLICY,
  buildCandidatesFromRawArticles,
  clusterCandidates,
  clusterCandidatesWithDecisionSupport,
  contentHash,
  evaluateDedupPair,
  simhashHex,
} from "../src/services/dedupEngine/domain.js";

describe("dedup engine domain", () => {
  it("handles empty/non-array raw payloads and title fallback", () => {
    const empty = buildCandidatesFromRawArticles((null as unknown) as any[]);
    expect(empty).toEqual([]);

    const fallback = buildCandidatesFromRawArticles([
      {
        id: 99,
        normalizedUrl: "https://example.com/fallback",
        title: "Fallback title",
        content: "",
        publishedAt: null,
      },
    ]);
    expect(fallback[0]?.content).toBe("Fallback title");
    expect(fallback[0]?.publishedAt).toBeNull();

    const emptyContent = buildCandidatesFromRawArticles([
      {
        id: 100,
        normalizedUrl: "",
        title: "",
        content: "",
        publishedAt: null,
      },
    ]);
    expect(emptyContent[0]?.content).toBe("");

    expect(clusterCandidates([])).toEqual([]);
  });

  it("builds fingerprinted candidates from raw articles", () => {
    const candidates = buildCandidatesFromRawArticles([
      {
        id: 1,
        normalizedUrl: "https://example.com/a",
        title: "Tesla expands battery line",
        content: "tesla battery line expansion",
        publishedAt: new Date("2026-02-26T00:00:00.000Z"),
      },
    ]);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.id).toBe(1);
    expect(candidates[0]?.embedding.length).toBeGreaterThan(0);
    expect(simhashHex(candidates[0]!.simhash)).toHaveLength(16);
    expect(contentHash(candidates[0]!.content)).toHaveLength(64);
  });

  it("clusters exact URL duplicates and keeps unrelated items separate", () => {
    const candidates = buildCandidatesFromRawArticles([
      {
        id: 1,
        normalizedUrl: "https://example.com/a",
        title: "Tesla battery line expansion",
        content: "tesla battery line expansion",
        publishedAt: new Date("2026-02-26T00:00:00.000Z"),
      },
      {
        id: 2,
        normalizedUrl: "https://example.com/a",
        title: "Tesla expands battery line",
        content: "tesla expands battery line quickly",
        publishedAt: new Date("2026-02-26T01:00:00.000Z"),
      },
      {
        id: 3,
        normalizedUrl: "https://example.com/b",
        title: "Unrelated policy update",
        content: "eu updates autonomous driving policy",
        publishedAt: new Date("2026-02-26T02:00:00.000Z"),
      },
    ]);

    const clusters = clusterCandidates(candidates);
    const sizes = clusters.map((item) => item.members.length).sort((a, b) => a - b);
    expect(sizes).toEqual([1, 2]);
    const duplicateCluster = clusters.find((item) => item.members.length === 2);
    expect(duplicateCluster?.reasons.join(",")).toContain("url");
  });

  it("can match by non-url similarity reasons (title/simhash/embedding)", () => {
    const candidates = buildCandidatesFromRawArticles([
      {
        id: 7,
        normalizedUrl: "https://example.com/a",
        title: "NVIDIA autonomous stack update",
        content: "nvidia autonomous stack update for av chips",
        publishedAt: new Date("2026-02-26T03:00:00.000Z"),
      },
      {
        id: 8,
        normalizedUrl: "https://example.com/b",
        title: "NVIDIA autonomous stack update",
        content: "nvidia autonomous stack update for av chips",
        publishedAt: new Date("2026-02-26T03:01:00.000Z"),
      },
    ]);

    const clusters = clusterCandidates(candidates);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.members.sort((a, b) => a - b)).toEqual([7, 8]);
    const reasons = clusters[0]?.reasons.join(",") || "";
    expect(reasons).toContain("title");
    expect(reasons).toContain("simhash");
    expect(reasons).toContain("embedding");
  });

  it("returns deterministic verdicts for exact, distinct, and ambiguous pairs", () => {
    const [exactA, exactB] = buildCandidatesFromRawArticles([
      {
        id: 11,
        normalizedUrl: "https://example.com/same",
        title: "OpenAI agent workflow update",
        content: "openai agent workflow update with safety controls",
        publishedAt: new Date("2026-02-26T03:10:00.000Z"),
      },
      {
        id: 12,
        normalizedUrl: "https://example.com/same",
        title: "OpenAI agent workflow update details",
        content: "openai agent workflow update and policy details",
        publishedAt: new Date("2026-02-26T03:11:00.000Z"),
      },
    ]);
    expect(evaluateDedupPair(exactA!, exactB!).verdict).toBe("duplicate");

    const [distinctA, distinctB] = buildCandidatesFromRawArticles([
      {
        id: 21,
        normalizedUrl: "https://example.com/a",
        title: "Battery recycling policy vote",
        content: "eu parliament votes battery recycling policy",
        publishedAt: new Date("2026-02-26T03:20:00.000Z"),
      },
      {
        id: 22,
        normalizedUrl: "https://example.com/b",
        title: "NVIDIA robotics co-design chip launch",
        content: "nvidia launches rubin chip for robotics and physical ai",
        publishedAt: new Date("2026-02-26T03:21:00.000Z"),
      },
    ]);
    expect(evaluateDedupPair(distinctA!, distinctB!).verdict).toBe("not_duplicate");

    const [borderlineA, borderlineB] = buildCandidatesFromRawArticles([
      {
        id: 31,
        normalizedUrl: "https://example.com/c",
        title: "Tesla supervised FSD testing in Austin",
        content: "tesla supervised fsd testing continues in austin with employee fleet",
        publishedAt: new Date("2026-02-26T03:30:00.000Z"),
      },
      {
        id: 32,
        normalizedUrl: "https://example.com/d",
        title: "Tesla expands FSD pilot in Austin",
        content: "tesla expands fsd pilot in austin with supervised rides and safety drivers",
        publishedAt: new Date("2026-02-26T03:31:00.000Z"),
      },
    ]);
    const borderline = evaluateDedupPair(
      borderlineA!,
      borderlineB!,
      { titleSimilarity: 0.95, simhashDistance: 2, embeddingSimilarity: 0.95 },
      DEFAULT_DEDUP_DECISION_POLICY,
    );
    expect(borderline.verdict).toBe("ambiguous");
  });

  it("uses the high-precision rule for one strong and two weak signals", () => {
    const [primary, candidate] = buildCandidatesFromRawArticles([
      {
        id: 33,
        normalizedUrl: "https://example.com/high-precision-a",
        title: "Tesla robotaxi supervised fleet expands in Austin",
        content: "tesla robotaxi supervised fleet expands in austin with safety drivers",
        publishedAt: null,
      },
      {
        id: 34,
        normalizedUrl: "https://example.com/high-precision-b",
        title: "Tesla robotaxi supervised fleet expands in Austin",
        content: "tesla robotaxi supervised fleet expands in austin with additional vehicles",
        publishedAt: null,
      },
    ]);
    const baseline = evaluateDedupPair(candidate!, primary!);

    const decision = evaluateDedupPair(
      candidate!,
      primary!,
      {
        titleSimilarity: baseline.metrics.titleSimilarity,
        simhashDistance: baseline.metrics.simhashDistance - 1,
        embeddingSimilarity: baseline.metrics.embeddingSimilarity + 0.01,
      },
      {
        ...DEFAULT_DEDUP_DECISION_POLICY,
        duplicateScoreThreshold: 0.1,
        weakSignalMargin: 0.08,
        simhashWeakDistanceDelta: 2,
      },
    );

    expect(decision.rule).toBe("high_precision_cross_signal");
    expect(decision.reasonCodes).toContain("title");
    expect(decision.reasonCodes).toContain("simhash_weak");
    expect(decision.reasonCodes).toContain("embedding_weak");
  });

  it("uses AI adjudication only for ambiguous pairs and accepts confident duplicate decisions", async () => {
    const candidates = buildCandidatesFromRawArticles([
      {
        id: 41,
        normalizedUrl: "https://example.com/e",
        title: "NVIDIA VLA pilot announced for warehouse robots",
        content: "nvidia vla pilot announced for warehouse robots with edge deployment plans",
        publishedAt: new Date("2026-02-26T03:40:00.000Z"),
      },
      {
        id: 42,
        normalizedUrl: "https://example.com/f",
        title: "Warehouse robotics pilot uses NVIDIA VLA stack",
        content: "warehouse robotics pilot uses nvidia vla stack and edge rollout timeline",
        publishedAt: new Date("2026-02-26T03:41:00.000Z"),
      },
    ]);
    const aiJudge = vi.fn(async () => ({
      verdict: "duplicate" as const,
      confidence: 0.93,
      reason: "same rollout event",
      provider: "local",
      model: "phi4:latest",
    }));

    const clusters = await clusterCandidatesWithDecisionSupport(candidates, {
      thresholds: { titleSimilarity: 0.95, simhashDistance: 2, embeddingSimilarity: 0.95 },
      aiJudge,
    });

    expect(aiJudge).toHaveBeenCalledTimes(1);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.members.sort((a, b) => a - b)).toEqual([41, 42]);
    expect(clusters[0]?.reasons.join(",")).toContain("ai_provider:local");
  });

  it("keeps deterministic duplicate path authoritative without AI invocation", async () => {
    const candidates = buildCandidatesFromRawArticles([
      {
        id: 51,
        normalizedUrl: "https://example.com/same-url",
        title: "OpenAI launches codex spark features",
        content: "openai launches codex spark features for long horizon tasks",
        publishedAt: new Date("2026-02-26T03:50:00.000Z"),
      },
      {
        id: 52,
        normalizedUrl: "https://example.com/same-url",
        title: "Codex spark features launched by OpenAI",
        content: "codex spark features launched by openai for agentic workflows",
        publishedAt: new Date("2026-02-26T03:51:00.000Z"),
      },
    ]);
    const aiJudge = vi.fn(async () => ({
      verdict: "not_duplicate" as const,
      confidence: 0.99,
      reason: "ignored",
      provider: "openai",
      model: "gpt-4o-mini",
    }));

    const clusters = await clusterCandidatesWithDecisionSupport(candidates, {
      aiJudge,
    });

    expect(aiJudge).not.toHaveBeenCalled();
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.members.sort((a, b) => a - b)).toEqual([51, 52]);
  });

  it("orders multiple ambiguous cluster matches before AI adjudication", async () => {
    const candidates = buildCandidatesFromRawArticles([
      {
        id: 61,
        normalizedUrl: "https://example.com/ambiguous-a",
        title: "Battery platform update",
        content: "battery platform update alpha",
        publishedAt: null,
      },
      {
        id: 62,
        normalizedUrl: "https://example.com/ambiguous-b",
        title: "Vehicle platform update",
        content: "vehicle platform update beta",
        publishedAt: null,
      },
      {
        id: 63,
        normalizedUrl: "https://example.com/ambiguous-c",
        title: "Battery vehicle platform update",
        content: "battery vehicle platform update alpha beta",
        publishedAt: null,
      },
    ]);
    const aiJudge = vi.fn(async () => ({
      verdict: "not_duplicate" as const,
      confidence: 0.99,
      reason: "different announcements",
      provider: "local",
      model: null,
    }));

    const clusters = await clusterCandidatesWithDecisionSupport(candidates, {
      policy: {
        ...DEFAULT_DEDUP_DECISION_POLICY,
        duplicateScoreThreshold: 2,
        distinctScoreThreshold: -1,
      },
      aiJudge,
    });

    expect(clusters).toHaveLength(3);
    expect(aiJudge).toHaveBeenCalledTimes(2);
  });

  it("handles missing primary candidate lookups defensively", () => {
    let unstableIdReads = 0;
    const unstableCandidate = {
      get id() {
        unstableIdReads += 1;
        return unstableIdReads === 1 ? 1001 : 9001;
      },
      normalizedUrl: "https://example.com/unstable",
      title: "unstable candidate",
      content: "unstable candidate content",
      publishedAt: new Date("2026-02-26T03:02:00.000Z"),
      simhash: 1n,
      embedding: [0.5, 0.5],
    } as any;

    const stableCandidate = {
      id: 1002,
      normalizedUrl: "https://example.com/stable",
      title: "stable candidate",
      content: "stable candidate content",
      publishedAt: new Date("2026-02-26T03:03:00.000Z"),
      simhash: 2n,
      embedding: [0.4, 0.6],
    };

    const clusters = clusterCandidates([unstableCandidate, stableCandidate], {
      titleSimilarity: 1,
      simhashDistance: 0,
      embeddingSimilarity: 1,
    });

    expect(clusters).toHaveLength(2);
    expect(clusters.every((item) => item.reasons.includes("single"))).toBe(true);
  });
});
