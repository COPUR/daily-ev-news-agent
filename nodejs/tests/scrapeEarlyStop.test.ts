import { describe, expect, it } from "vitest";
import { updateOutOfRangeEarlyStopState } from "../src/services/connectors/scrape.js";

function applySequence(args: { sequence: number[]; windowStartEpochMs: number; threshold: number }) {
  let state = { sawInOrAfterWindowStart: false, outOfRangeStreak: 0, stopped: false };
  for (const publishedAtEpochMs of args.sequence) {
    state = updateOutOfRangeEarlyStopState({
      state,
      publishedAtEpochMs,
      windowStartEpochMs: args.windowStartEpochMs,
      threshold: args.threshold,
    });
    if (state.stopped) break;
  }
  return state;
}

describe("Scrape early-stop (out-of-range streak)", () => {
  it("does not early-stop before seeing any in-window items (pinned old items at top)", () => {
    const windowStartEpochMs = Date.parse("2026-02-13T00:00:00.000Z");
    const state = applySequence({
      sequence: Array.from({ length: 12 }, () => Date.parse("2026-02-01T10:00:00.000Z")),
      windowStartEpochMs,
      threshold: 8,
    });
    expect(state.stopped).toBe(false);
    expect(state.outOfRangeStreak).toBe(0);
    expect(state.sawInOrAfterWindowStart).toBe(false);
  });

  it("early-stops after N consecutive out-of-range items once in-window content has been seen", () => {
    const windowStartEpochMs = Date.parse("2026-02-13T00:00:00.000Z");
    const state = applySequence({
      sequence: [
        Date.parse("2026-02-16T12:00:00.000Z"),
        ...Array.from({ length: 8 }, () => Date.parse("2026-02-12T23:00:00.000Z")),
      ],
      windowStartEpochMs,
      threshold: 8,
    });
    expect(state.sawInOrAfterWindowStart).toBe(true);
    expect(state.stopped).toBe(true);
    expect(state.outOfRangeStreak).toBe(8);
  });

  it("ignores old items until seeing in-window, then can early-stop later", () => {
    const windowStartEpochMs = Date.parse("2026-02-13T00:00:00.000Z");
    const state = applySequence({
      sequence: [
        ...Array.from({ length: 10 }, () => Date.parse("2026-02-01T09:00:00.000Z")),
        Date.parse("2026-02-15T00:00:00.000Z"),
        ...Array.from({ length: 8 }, () => Date.parse("2026-02-12T22:00:00.000Z")),
      ],
      windowStartEpochMs,
      threshold: 8,
    });
    expect(state.sawInOrAfterWindowStart).toBe(true);
    expect(state.stopped).toBe(true);
    expect(state.outOfRangeStreak).toBe(8);
  });

  it("uses epoch boundaries consistently across far-east/far-west timezone offsets", () => {
    const windowStartEpochMs = Date.parse("2026-02-22T00:00:00.000Z");
    const state = applySequence({
      sequence: [
        Date.parse("2026-02-22T13:30:00.000-12:00"),
        Date.parse("2026-02-22T00:30:00.000+14:00"),
        ...Array.from({ length: 8 }, () => Date.parse("2026-02-21T20:00:00.000Z")),
      ],
      windowStartEpochMs,
      threshold: 8,
    });
    expect(state.sawInOrAfterWindowStart).toBe(true);
    expect(state.stopped).toBe(true);
    expect(state.outOfRangeStreak).toBe(8);
  });
});
