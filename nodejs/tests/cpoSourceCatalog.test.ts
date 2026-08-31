import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildCpoSourceConfigSeeds } from "../src/services/cpoPricingEngine/sourceCatalog.js";

describe("CPO source catalog", () => {
  it("loads EPDK list and applies enablement list to seed source configs", () => {
    const seeds = buildCpoSourceConfigSeeds({
      catalogCsvPath: path.resolve(process.cwd(), "data/cpo/epdk_licenses_current.csv"),
      enablementPath: path.resolve(process.cwd(), "config/cpo-scraper-enablement.json"),
      supportedReviewerKeys: ["solarsarj", "zes"],
    });

    expect(seeds).toHaveLength(180);
    expect(new Set(seeds.map((item) => item.cpoKey)).size).toBe(180);
    expect(seeds.find((item) => item.cpoKey === "teknus")).toBeTruthy();
    expect(seeds.find((item) => item.cpoKey === "teknus")?.legalNameShort).toContain("TEKNUS");
    expect(seeds.find((item) => item.cpoKey === "solarsarj")?.enabled).toBe(true);
    expect(seeds.find((item) => item.cpoKey === "zes")?.enabled).toBe(true);
    expect(seeds.find((item) => item.cpoKey === "fastinenergy")).toBeTruthy();
    expect(seeds.find((item) => item.cpoKey === "interenergyelectricchargingunit")).toBeTruthy();
    expect(seeds.find((item) => item.cpoKey === "astorsarj")).toBeTruthy();
    expect(seeds.find((item) => item.cpoKey === "petrodem")).toBeFalsy();
    expect(seeds.every((item) => item.catalogAuthority === "epdk")).toBe(true);
    expect(seeds.every((item) => item.licenseStatus === "active")).toBe(true);
    expect(new Set(seeds.map((item) => item.licenseNumber)).size).toBe(180);

    const enabledKeys = seeds.filter((item) => item.enabled).map((item) => item.cpoKey).sort();
    expect(enabledKeys).toEqual(["solarsarj", "zes"]);
    expect(seeds.every((item) => item.tenantId === item.cpoKey)).toBe(true);
  });
});
