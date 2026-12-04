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

  it("classifies scrape robots_audit disallowed warnings as DISABLED and covers status/text edge inputs", () => {
    // RED-first check: scrape connector emits `robots_audit:*_disallowed:...`
    expect(
      classifyZeroIngestionReason({
        warnings: ["robots_audit:list_disallowed:https://example.com/news"],
        fetchedItems: 0,
      }),
    ).toBe("DISABLED");
    expect(
      classifyZeroIngestionReason({
        warnings: ["robots_audit:article_disallowed:https://example.com/post"],
      }),
    ).toBe("DISABLED");

    expect(classifyZeroIngestionReason({ statusCode: 401 })).toBe("BLOCKED_HTTP");
    expect(classifyZeroIngestionReason({ statusCode: 406 })).toBe("BLOCKED_HTTP");
    expect(classifyZeroIngestionReason({ statusCode: 451 })).toBe("BLOCKED_HTTP");
    expect(classifyZeroIngestionReason({ statusCode: 408 })).toBe("TIMEOUT");
    expect(classifyZeroIngestionReason({ errors: "ETIMEDOUT single string error" })).toBe("TIMEOUT");
    expect(classifyZeroIngestionReason({ warnings: "empty result single string warning" })).toBe("PARSE_EMPTY");
    expect(classifyZeroIngestionReason({ outcome: "failed", fetchedItems: 0 })).toBe("UNKNOWN");
    expect(classifyZeroIngestionReason({ reason: "unmapped_custom_reason", fetchedItems: 0 })).toBe("UNKNOWN");
    expect(classifyZeroIngestionReason({ fetchedItems: -1 })).toBe("UNKNOWN");
  });

  it("handles Date/string timestamps, clamp bounds, resetSource, tie-breaking, and full-active eviction", () => {
    const tracker = new IngestionStreakTracker({
      maxSources: Number.NaN,
      maxHistoryPerSource: 0,
      maxCounter: -10,
      topCausesLimit: 99,
      topSourcesLimit: 200,
      now: () => new Date("invalid-clock"),
    });
    expect(tracker.getSummary().bounds).toEqual({
      maxSources: 500,
      maxHistoryPerSource: 1,
      maxCounter: 1,
    });

    expect(() => tracker.record({ sourceId: "   ", acceptedItems: 0 })).toThrow(/sourceId is required/);

    const withDates = tracker.record({
      sourceId: "d1",
      acceptedItems: 0,
      statusCode: 403,
      observedAt: new Date("2026-09-05T08:00:00.000Z"),
    });
    expect(withDates?.lastZeroAt).toBe("2026-09-05T08:00:00.000Z");

    const withInvalidDates = tracker.record({
      sourceId: "d1",
      acceptedItems: 0,
      statusCode: 408,
      observedAt: new Date("invalid"),
    });
    expect(withInvalidDates?.lastEvaluatedAt).toBe("2026-09-05T08:00:00.000Z");

    const withBlankDate = tracker.record({
      sourceId: "d1",
      acceptedItems: 1,
      observedAt: "   ",
    });
    expect(withBlankDate?.activeStreak).toBe(0);
    expect(withBlankDate?.lastAcceptedAt).toBeNull();

    // Canonical tie-breaking when counts are equal (BLOCKED_HTTP comes before TIMEOUT)
    const ties = buildTopIngestionCauses({
      BLOCKED_HTTP: 2,
      PARSE_EMPTY: 0,
      RATE_LIMITED: 0,
      TIMEOUT: 2,
      DISABLED: 0,
      UNKNOWN: 0,
    }, 1);
    expect(ties).toEqual([{ reason: "BLOCKED_HTTP", count: 2, share: 0.5 }]);

    // Bounded capacity eviction when all sources are active + updating existing source does not evict
    const capped = new IngestionStreakTracker({ maxSources: 2, ignorePolledSkips: false });
    capped.record({ sourceId: "b", acceptedItems: 0, statusCode: 403 });
    capped.record({ sourceId: "a", acceptedItems: 0, statusCode: 403 });
    // Updating existing source at capacity must not evict
    capped.record({ sourceId: "b", acceptedItems: 0, statusCode: 429 });
    expect(capped.getSummary().evictedSourceCount).toBe(0);
    // Adding third active source evicts oldest-sequence active source ("a")
    capped.record({ sourceId: "c", acceptedItems: 0, skipReason: "not_due", skipped: true });
    expect(capped.getSummary().evictedSourceCount).toBe(1);
    expect(capped.getSource("a")).toBeNull();

    // listSources & topStreakingSources sorting across equal streaks / maxStreak / sourceId
    const sortedTracker = new IngestionStreakTracker();
    sortedTracker.record({ sourceId: "z", acceptedItems: 0, statusCode: 403 });
    sortedTracker.record({ sourceId: "m", acceptedItems: 0, statusCode: 403 });
    sortedTracker.record({ sourceId: "m", acceptedItems: 0, statusCode: 403 });
    sortedTracker.record({ sourceId: "k", acceptedItems: 0, statusCode: 403 });
    sortedTracker.record({ sourceId: "k", acceptedItems: 2 });
    sortedTracker.record({ sourceId: "k", acceptedItems: 0, statusCode: 403 });
    // Now: m (active=2,max=2), k (active=1,max=1), z (active=1,max=1); make k have max=2
    sortedTracker.record({ sourceId: "p", acceptedItems: 0, statusCode: 403 });
    sortedTracker.record({ sourceId: "p", acceptedItems: 0, statusCode: 403 });
    sortedTracker.record({ sourceId: "p", acceptedItems: 1 });
    sortedTracker.record({ sourceId: "p", acceptedItems: 0, statusCode: 403 });

    expect(sortedTracker.listSources().map((item) => item.sourceId)).toEqual(["m", "p", "k", "z"]);
    expect(sortedTracker.getSummary().topStreakingSources.map((item) => item.sourceId)).toEqual(["m", "p", "k", "z"]);

    expect(sortedTracker.resetSource("non-existent")).toBeNull();
    const resetSnap = sortedTracker.resetSource("m", new Date("2026-09-05T15:00:00.000Z"));
    expect(resetSnap).toMatchObject({
      sourceId: "m",
      activeStreak: 0,
      maxStreak: 2,
      lastZeroReason: null,
      lastAcceptedAt: "2026-09-05T15:00:00.000Z",
    });

    // Run summary adapter handles skipDetails.warning, accessDecision, skipped=false override, and malformed rows
    const runTracker = new IngestionStreakTracker();
    const recorded = recordIngestionRunStreaks(runTracker, {
      sources: [
        { sourceId: "" },
        {
          sourceId: "unconf",
          ingested: 0,
          skipped: true,
          skipReason: "unconfigured",
          skipDetails: { warning: "Grok connector disabled" },
        },
        {
          sourceId: "access-off",
          ingested: 0,
          skipped: true,
          skipReason: "source_access_disabled",
          accessDecision: { state: "disabled", reasonCode: "DISABLED" },
        },
        {
          sourceId: "forced-not-due",
          ingested: 0,
          skipped: false,
          skipReason: "not_due",
          outcome: "failed",
        },
      ],
    });
    expect(recorded.map((item) => [item.sourceId, item.lastZeroReason])).toEqual([
      ["unconf", "DISABLED"],
      ["access-off", "DISABLED"],
      ["forced-not-due", "UNKNOWN"],
    ]);
  });
});
