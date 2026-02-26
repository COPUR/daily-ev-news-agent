import { describe, expect, it } from "vitest";
import {
  buildCandidatesFromRawArticles,
  clusterCandidates,
  contentHash,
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
