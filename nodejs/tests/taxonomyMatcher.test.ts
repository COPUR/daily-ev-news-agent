import { describe, expect, it } from "vitest";
import { evaluate2026Signal, listTrendPacks, parseSourceSignalConfig } from "../src/services/taxonomy.js";

describe("taxonomy matcher", () => {
  it("exposes all required 2026 trend groups", () => {
    const groups = listTrendPacks();
    const labels = groups.map((group) => group.label);
    expect(labels).toContain("NVIDIA/Physical AI");
    expect(labels).toContain("Tesla/FSD");
    expect(labels).toContain("OpenAI/Agentic");
    expect(labels).toContain("General");
  });

  it("matches NVIDIA CoT trajectories and VLA terms", () => {
    const config = parseSourceSignalConfig({
      termPacks: ["nvidia_cot_trajectories", "nvidia_vla"],
      minSignalScore: 1,
    });
    const signal = evaluate2026Signal(
      {
        title: "Physical AI update",
        summary: "NVIDIA shared CoT trajectories and a new vision-language-action stack.",
      },
      config,
    );

    expect(signal.is2026Trend).toBe(true);
    expect(signal.accepted).toBe(true);
    expect(signal.packHits.map((item) => item.packId)).toEqual(
      expect.arrayContaining(["nvidia_cot_trajectories", "nvidia_vla"]),
    );
  });
});
