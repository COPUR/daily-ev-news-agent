import { describe, expect, it } from "vitest";
import {
  analyzeIngestionStreaks,
  buildTopIngestionCauses,
  classifyZeroIngestionReason,
  createEmptyReasonCounts,
  INGESTION_ZERO_STREAK_REASONS,
  IngestionStreakTracker,
  recordIngestionRunStreaks,
} from "../src/services/ingestionStreakAnalytics.js";

describe("ingestionStreakAnalytics", () => {
  it("classifies zero-ingestion failures into the six closed reason buckets", () => {
    expect(INGESTION_ZERO_STREAK_REASONS).toEqual([
      "BLOCKED_HTTP",
      "PARSE_EMPTY",
      "RATE_LIMITED",
      "TIMEOUT",
      "DISABLED",
      "UNKNOWN",
    ]);

    expect(classifyZeroIngestionReason({ statusCode: 403 })).toBe("BLOCKED_HTTP");
    expect(classifyZeroIngestionReason({ warnings: ["source_blocked:https://example.com:cloudflare"] })).toBe("BLOCKED_HTTP");
    expect(classifyZeroIngestionReason({ statusCode: 429 })).toBe("RATE_LIMITED");
    expect(classifyZeroIngestionReason({ errors: ["HTTP 429 Too Many Requests; Retry-After=60"] })).toBe("RATE_LIMITED");
    expect(classifyZeroIngestionReason({ statusCode: 504 })).toBe("TIMEOUT");
    expect(classifyZeroIngestionReason({ errors: ["ETIMEDOUT waiting for upstream socket"] })).toBe("TIMEOUT");
    expect(classifyZeroIngestionReason({ disabled: true })).toBe("DISABLED");
    expect(classifyZeroIngestionReason({ skipReason: "source_access_disabled" })).toBe("DISABLED");
    expect(classifyZeroIngestionReason({ warnings: ["X connector disabled: missing token"] })).toBe("DISABLED");
    expect(classifyZeroIngestionReason({ acceptedItems: 0, fetchedItems: 0 })).toBe("PARSE_EMPTY");
    expect(classifyZeroIngestionReason({ warnings: ["generic_no_tariff_lines_found; empty result"] })).toBe("PARSE_EMPTY");
    expect(classifyZeroIngestionReason({ reason: "rate_limited" })).toBe("RATE_LIMITED");
    expect(classifyZeroIngestionReason({ acceptedItems: 0 })).toBe("UNKNOWN");
    expect(classifyZeroIngestionReason({ errors: ["ECONNRESET unexpected socket drop"] })).toBe("UNKNOWN");
  });

  it("tracks active streaks, preserves maxStreak, and resets active state on accepted items", () => {
    const tracker = new IngestionStreakTracker({
      now: () => new Date("2026-09-05T12:00:00.000Z"),
    });

    const s1 = tracker.record({
      sourceId: "src-1",
      sourceName: "Electrive",
      acceptedItems: 0,
      statusCode: 403,
      observedAt: "2026-09-05T09:00:00.000Z",
    });
    expect(s1).toMatchObject({
      sourceId: "src-1",
      activeStreak: 1,
      maxStreak: 1,
      isZeroStreakActive: true,
      lastZeroReason: "BLOCKED_HTTP",
      lastReason: "BLOCKED_HTTP",
      totalZeroIngestionRuns: 1,
      totalAcceptedRuns: 0,
    });

    const s2 = tracker.record({
      sourceId: "src-1",
      acceptedItems: 0,
      errors: ["Request timeout after 25s"],
      observedAt: "2026-09-05T10:00:00.000Z",
    });
    expect(s2).toMatchObject({
      sourceName: "Electrive",
      activeStreak: 2,
      maxStreak: 2,
      lastZeroReason: "TIMEOUT",
      activeStreakReasonCounts: {
        BLOCKED_HTTP: 1,
        TIMEOUT: 1,
        PARSE_EMPTY: 0,
        RATE_LIMITED: 0,
        DISABLED: 0,
        UNKNOWN: 0,
      },
    });

    const recovered = tracker.record({
      sourceId: "src-1",
      acceptedItems: 4,
      observedAt: "2026-09-05T11:00:00.000Z",
    });
    expect(recovered).toMatchObject({
      activeStreak: 0,
      maxStreak: 2,
      isZeroStreakActive: false,
      lastZeroReason: null,
      lastReason: "TIMEOUT",
      lastAcceptedAt: "2026-09-05T11:00:00.000Z",
      totalAcceptedRuns: 1,
      totalAcceptedItems: 4,
      totalZeroIngestionRuns: 2,
      activeStreakReasonCounts: createEmptyReasonCounts(),
      reasonCounts: {
        BLOCKED_HTTP: 1,
        TIMEOUT: 1,
        PARSE_EMPTY: 0,
        RATE_LIMITED: 0,
        DISABLED: 0,
        UNKNOWN: 0,
      },
    });

    const relapsed = tracker.record({
      sourceId: "src-1",
      acceptedItems: 0,
      fetchedItems: 0,
      observedAt: "2026-09-05T12:00:00.000Z",
    });
    expect(relapsed).toMatchObject({
      activeStreak: 1,
      maxStreak: 2,
      lastZeroReason: "PARSE_EMPTY",
      activeStreakReasonCounts: {
        BLOCKED_HTTP: 0,
        TIMEOUT: 0,
        PARSE_EMPTY: 1,
        RATE_LIMITED: 0,
        DISABLED: 0,
        UNKNOWN: 0,
      },
    });
  });

  it("enforces bounded counters, bounded per-source history, and bounded source cardinality", () => {
    const tracker = new IngestionStreakTracker({
      maxSources: 2,
      maxHistoryPerSource: 3,
      maxCounter: 5,
    });

    for (let i = 0; i < 8; i += 1) {
      tracker.record({
        sourceId: "noisy-source",
        acceptedItems: 0,
        statusCode: i < 4 ? 403 : 429,
      });
    }

    const noisy = tracker.getSource("noisy-source")!;
    expect(noisy.activeStreak).toBe(5);
    expect(noisy.maxStreak).toBe(5);
    expect(noisy.totalEvaluatedRuns).toBe(5);
    expect(noisy.totalZeroIngestionRuns).toBe(5);
    expect(noisy.recentWindowSize).toBe(3);
    expect(noisy.recentSampleCount).toBe(3);
    expect(noisy.recentReasonCounts).toEqual({
      BLOCKED_HTTP: 0,
      PARSE_EMPTY: 0,
      RATE_LIMITED: 3,
      TIMEOUT: 0,
      DISABLED: 0,
      UNKNOWN: 0,
    });
    expect(Object.keys(noisy.reasonCounts).sort()).toEqual([...INGESTION_ZERO_STREAK_REASONS].sort());

    // Add an inactive healthy source, then exceed maxSources=2 -> inactive source is evicted first.
    tracker.record({ sourceId: "healthy-source", acceptedItems: 2 });
    tracker.record({ sourceId: "blocked-source-2", acceptedItems: 0, statusCode: 403 });

    const summary = tracker.getSummary();
    expect(summary.trackedSourceCount).toBe(2);
    expect(summary.evictedSourceCount).toBe(1);
    expect(tracker.getSource("healthy-source")).toBeNull();
    expect(tracker.getSource("noisy-source")).not.toBeNull();
    expect(tracker.getSource("blocked-source-2")).not.toBeNull();
  });

  it("ignores polling/backoff skips by default while recording disabled sources", () => {
    const tracker = new IngestionStreakTracker();

    tracker.record({ sourceId: "s-poll", acceptedItems: 0, statusCode: 504 });
    const skippedNotDue = tracker.record({
      sourceId: "s-poll",
      acceptedItems: 0,
      skipped: true,
      skipReason: "not_due",
    });
    const skippedBackoff = tracker.record({
      sourceId: "s-poll",
      acceptedItems: 0,
      skipped: true,
      skipReason: "backoff",
    });

    expect(skippedNotDue).toBeNull();
    expect(skippedBackoff).toBeNull();
    expect(tracker.getSource("s-poll")?.activeStreak).toBe(1);

    const disabledSnap = tracker.record({
      sourceId: "s-disabled",
      acceptedItems: 0,
      skipped: true,
      skipReason: "source_access_disabled",
    });
    expect(disabledSnap?.activeStreak).toBe(1);
    expect(disabledSnap?.lastZeroReason).toBe("DISABLED");
  });

  it("builds deterministic fleet top causes and integrates with ingestion run summaries", () => {
    const tracker = new IngestionStreakTracker({ topCausesLimit: 3, topSourcesLimit: 2 });

    recordIngestionRunStreaks(
      tracker,
      {
        sources: [
          { sourceId: "a", sourceName: "Source A", fetched: 0, ingested: 0, warnings: ["source_blocked:https://a.example:403"], errors: ["HTTP 403"], skipped: false },
          { sourceId: "b", sourceName: "Source B", fetched: 0, ingested: 0, warnings: [], errors: [], skipped: false },
          { sourceId: "c", sourceName: "Source C", fetched: 2, ingested: 2, warnings: [], errors: [], skipped: false },
        ],
      },
      "2026-09-05T10:00:00.000Z",
    );
    recordIngestionRunStreaks(
      tracker,
      {
        sources: [
          { sourceId: "a", sourceName: "Source A", fetched: 0, ingested: 0, errors: ["ETIMEDOUT"], skipped: false },
          { sourceId: "b", sourceName: "Source B", fetched: 1, ingested: 0, warnings: [], errors: [], skipped: false },
        ],
      },
      "2026-09-05T11:00:00.000Z",
    );

    const summary = tracker.getSummary();
    expect(summary.trackedSourceCount).toBe(3);
    expect(summary.activeZeroStreakSourceCount).toBe(2);
    expect(summary.totalZeroIngestionEvents).toBe(4);
    expect(summary.topCauses).toEqual([
      { reason: "PARSE_EMPTY", count: 2, share: 0.5, affectedSourceCount: 1, activeAffectedSourceCount: 1 },
      { reason: "BLOCKED_HTTP", count: 1, share: 0.25, affectedSourceCount: 1, activeAffectedSourceCount: 1 },
      { reason: "TIMEOUT", count: 1, share: 0.25, affectedSourceCount: 1, activeAffectedSourceCount: 1 },
    ]);
    expect(summary.topStreakingSources).toHaveLength(2);
    expect(summary.topStreakingSources[0]).toMatchObject({
      sourceId: "a",
      activeStreak: 2,
      lastZeroReason: "TIMEOUT",
    });

    const batch = analyzeIngestionStreaks([
      { sourceId: "x", acceptedItems: 0, statusCode: 429 },
      { sourceId: "x", acceptedItems: 0, statusCode: 429 },
    ]);
    expect(batch.summary.topCauses[0]?.reason).toBe("RATE_LIMITED");
    expect(buildTopIngestionCauses(createEmptyReasonCounts())).toEqual([]);
  });
});
