import { beforeEach, describe, expect, it, vi } from "vitest";
import { listKnownCpoParserKeys, reviewKnownCpoPricingByKey } from "../src/services/cpoPricing/known.js";
import { reviewGenericCpoPricing } from "../src/services/cpoPricing/generic.js";

vi.mock("../src/services/cpoPricing/generic.js", () => ({
  reviewGenericCpoPricing: vi.fn(async (input: {
    cpoKey: string;
    cpoName: string;
    sourceType: "official" | "aggregator";
    pricingUrlHint: string | null;
  }) => ({
    cpoKey: input.cpoKey,
    cpoName: input.cpoName,
    sourceType: input.sourceType,
    pricingUrl: String(input.pricingUrlHint || ""),
    fetchedAt: "2026-02-26T00:00:00.000Z",
    sourceUpdatedAt: null,
    lines: [],
    policy: { clauses: {} },
    notes: [],
    warnings: [],
  })),
}));

describe("known cpo parsers", () => {
  beforeEach(() => {
    vi.mocked(reviewGenericCpoPricing).mockClear();
  });

  it("exposes a stable list of known parser keys", () => {
    const keys = listKnownCpoParserKeys();
    expect(keys).toContain("trugo");
    expect(keys).toContain("esarj");
    expect(keys).toContain("epower");
    expect(keys).toContain("aksasarj");
    expect(keys).toContain("sarjet");
    expect(keys).toContain("tuncmatik");
  });

  it("routes a known key to generic parser with official URL hint", async () => {
    const result = await reviewKnownCpoPricingByKey("trugo");
    expect(result.cpoKey).toBe("trugo");
    expect(result.cpoName).toBe("Trugo");
    expect(result.pricingUrl).toBe("https://www.trugo.com.tr/price");

    expect(vi.mocked(reviewGenericCpoPricing)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reviewGenericCpoPricing).mock.calls[0]?.[0]).toMatchObject({
      cpoKey: "trugo",
      cpoName: "Trugo",
      sourceType: "official",
      pricingUrlHint: "https://www.trugo.com.tr/price",
    });
  });

  it("throws on unknown known-parser key", async () => {
    await expect(reviewKnownCpoPricingByKey("unknown-cpo")).rejects.toThrow(/unknown known cpo parser key/i);
  });
});
