import { describe, expect, it } from "vitest";
import { normalizeXHandle } from "../src/utils/x.js";

describe("X handle normalization", () => {
  it("extracts from full x.com URL", () => {
    expect(normalizeXHandle("https://x.com/Tesla")).toBe("tesla");
  });

  it("extracts from twitter.com URL", () => {
    expect(normalizeXHandle("https://twitter.com/NVIDIA/")).toBe("nvidia");
  });

  it("trims @ prefix and invalid chars", () => {
    expect(normalizeXHandle("@OpenAI!")).toBe("openai");
  });
});

