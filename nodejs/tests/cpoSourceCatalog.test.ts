import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildCpoSourceConfigSeeds } from "../src/services/cpoPricingEngine/sourceCatalog.js";

describe("CPO source catalog", () => {
  it("loads EPDK list and applies enablement list to seed source configs", () => {
    const seeds = buildCpoSourceConfigSeeds({
      catalogCsvPath: path.resolve(process.cwd(), "data/cpo/epdk_licenses_2026-02-25.csv"),
      enablementPath: path.resolve(process.cwd(), "config/cpo-scraper-enablement.json"),
      supportedReviewerKeys: ["solarsarj", "zes"],
    });

    expect(seeds.length).toBeGreaterThanOrEqual(180);
    expect(seeds.find((item) => item.cpoKey === "teknus")).toBeTruthy();
    expect(seeds.find((item) => item.cpoKey === "teknus")?.legalNameShort).toContain("TEKNUS");
    expect(seeds.find((item) => item.cpoKey === "solarsarj")?.enabled).toBe(true);
    expect(seeds.find((item) => item.cpoKey === "zes")?.enabled).toBe(true);

    const enabledKeys = seeds.filter((item) => item.enabled).map((item) => item.cpoKey).sort();
    expect(enabledKeys).toEqual(["solarsarj", "zes"]);
    expect(seeds.every((item) => item.tenantId === item.cpoKey)).toBe(true);
  });
});
