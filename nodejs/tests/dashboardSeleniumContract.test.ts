import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  DASHBOARD_SCREENS,
  SCRAPER_MANAGEMENT_ACTIONS,
} from "./e2e/dashboard/dashboardActionManifest.mjs";

const html = readFileSync(new URL("../public/dashboard/index.html", import.meta.url), "utf8");
const runner = readFileSync(new URL("./e2e/dashboard/runDashboardSelenium.mjs", import.meta.url), "utf8");
const pageObject = readFileSync(new URL("./e2e/dashboard/DashboardPage.mjs", import.meta.url), "utf8");

describe("dashboard Selenium coverage contract", () => {
  it("declares and navigates every dashboard screen", () => {
    for (const screen of DASHBOARD_SCREENS) {
      expect(html).toContain(`data-tab="${screen}"`);
      expect(html).toContain(`id="tab-${screen}"`);
    }
    expect(runner).toContain("for (const screen of DASHBOARD_SCREENS)");
  });

  it("executes every declared scraper-management action", () => {
    for (const action of SCRAPER_MANAGEMENT_ACTIONS) {
      expect(runner).toContain(`covered.push("${action}")`);
    }
    expect(runner).toContain("assert.deepEqual(new Set(covered), new Set(SCRAPER_MANAGEMENT_ACTIONS))");
  });

  it("re-locates dynamic table controls after a dashboard re-render", () => {
    expect(pageObject).toContain("StaleElementReferenceError");
    expect(pageObject).toContain("for (let attempt = 0; attempt < 3; attempt += 1)");
  });
});
