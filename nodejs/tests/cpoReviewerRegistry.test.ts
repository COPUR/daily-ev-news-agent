import { describe, expect, it } from "vitest";
import {
  hasCpoReviewer,
  listSupportedCpoReviewers,
  resolveSupportedCpoKey,
} from "../src/services/cpoPricing/index.js";

describe("cpo reviewer registry", () => {
  it("exposes canonical + catalog-backed reviewer keys", () => {
    const keys = listSupportedCpoReviewers();
    expect(keys).toContain("solarsarj");
    expect(keys).toContain("zes");
    expect(keys).toContain("teknus");
    expect(keys.length).toBeGreaterThanOrEqual(180);
  });

  it("resolves aliases and catalog-backed keys", () => {
    expect(resolveSupportedCpoKey("solar-sarj")).toBe("solarsarj");
    expect(resolveSupportedCpoKey("Teknus")).toBe("teknus");
    expect(hasCpoReviewer("teknus")).toBe(true);
  });
});

