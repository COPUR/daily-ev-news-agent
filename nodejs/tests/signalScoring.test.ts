import { describe, expect, it } from "vitest";
import { evaluate2026Signal, parseSourceSignalConfig } from "../src/services/taxonomy.js";

describe("signal scoring", () => {
  it("rejects records when exclude keywords are present", () => {
    const config = parseSourceSignalConfig({
      excludeKeywords: ["rumor", "sponsored"],
      minSignalScore: 0,
    });
    const signal = evaluate2026Signal(
      {
        title: "Rumor: autonomous breakthrough",
        summary: "This is still a rumor and sponsored leak.",
      },
      config,
    );

    expect(signal.accepted).toBe(false);
    expect(signal.skipReason).toContain("exclude_keyword");
    expect(signal.excludeHits).toContain("rumor");
  });

  it("enforces minSignalScore when trend signals are weak", () => {
    const config = parseSourceSignalConfig({
      includeKeywords: ["autonomy"],
      termPacks: ["openai_long_horizon_tasks"],
      minSignalScore: 7,
    });
    const signal = evaluate2026Signal(
      {
        title: "Autonomy note",
        summary: "Incremental update.",
      },
      config,
    );

    expect(signal.accepted).toBe(false);
    expect(signal.skipReason).toContain("signal_score_below_min");
  });

  it("accepts high-signal records with trend terms", () => {
    const config = parseSourceSignalConfig({
      includeKeywords: ["agentic"],
      termPacks: ["openai_agentic_security", "openai_long_horizon_tasks"],
      minSignalScore: 3,
    });
    const signal = evaluate2026Signal(
      {
        title: "Agentic security for long-horizon tasks",
        summary: "The system introduces sandboxed agents and long horizon planning.",
      },
      config,
    );

    expect(signal.accepted).toBe(true);
    expect(signal.is2026Trend).toBe(true);
    expect(signal.jargonScore).toBeGreaterThan(0);
  });
});
