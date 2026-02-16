import { describe, expect, it } from "vitest";
import { updateOutOfRangeEarlyStopState } from "../src/services/connectors/scrape.js";

function applySequence(args: { sequence: string[]; windowStartDate: string; threshold: number }) {
  let state = { sawInOrAfterWindowStart: false, outOfRangeStreak: 0, stopped: false };
  for (const dateOnly of args.sequence) {
    state = updateOutOfRangeEarlyStopState({
      state,
      dateOnly,
      windowStartDate: args.windowStartDate,
      threshold: args.threshold,
    });
    if (state.stopped) break;
  }
  return state;
}

describe("Scrape early-stop (out-of-range streak)", () => {
  it("does not early-stop before seeing any in-window items (pinned old items at top)", () => {
    const state = applySequence({
      sequence: Array.from({ length: 12 }, () => "2026-02-01"),
      windowStartDate: "2026-02-13",
      threshold: 8,
    });
    expect(state.stopped).toBe(false);
    expect(state.outOfRangeStreak).toBe(0);
    expect(state.sawInOrAfterWindowStart).toBe(false);
  });

  it("early-stops after N consecutive out-of-range items once in-window content has been seen", () => {
    const state = applySequence({
      sequence: ["2026-02-16", ...Array.from({ length: 8 }, () => "2026-02-12")],
      windowStartDate: "2026-02-13",
      threshold: 8,
    });
    expect(state.sawInOrAfterWindowStart).toBe(true);
    expect(state.stopped).toBe(true);
    expect(state.outOfRangeStreak).toBe(8);
  });

  it("ignores old items until seeing in-window, then can early-stop later", () => {
    const state = applySequence({
      sequence: [...Array.from({ length: 10 }, () => "2026-02-01"), "2026-02-15", ...Array.from({ length: 8 }, () => "2026-02-12")],
      windowStartDate: "2026-02-13",
      threshold: 8,
    });
    expect(state.sawInOrAfterWindowStart).toBe(true);
    expect(state.stopped).toBe(true);
    expect(state.outOfRangeStreak).toBe(8);
  });
});

