import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DASHBOARD_DEFAULT_TAB,
  getBauSetupBlockers,
  SETUP_BLOCKING_BANNER_DURATION_MS,
} from "../public/dashboard/setupLandingPolicy.js";

const html = readFileSync(new URL("../public/dashboard/index.html", import.meta.url), "utf8");
const app = readFileSync(new URL("../public/dashboard/app.js", import.meta.url), "utf8");

describe("dashboard setup landing policy", () => {
  it("lands on review instead of installation", () => {
    expect(DASHBOARD_DEFAULT_TAB).toBe("review");
    expect(html).toContain('<button data-tab="setup">Install</button>');
    expect(html).toContain('<button data-tab="review" class="active">Review</button>');
    expect(html).toContain('<section id="tab-setup" class="tab setup-tab">');
    expect(html).toContain('<section id="tab-review" class="tab active">');
    expect(app).toContain("activateTab(DASHBOARD_DEFAULT_TAB)");
  });

  it("does not notify when BAU prerequisites are complete", () => {
    expect(getBauSetupBlockers({
      sourceReady: true,
      providerReady: true,
      xWriteReady: false,
      health: "warn",
    })).toEqual([]);
  });

  it("lists only crucial BAU blockers", () => {
    expect(getBauSetupBlockers({
      sourceReady: false,
      providerReady: false,
      provider: "openai",
      xWriteReady: false,
      health: "fail",
    })).toEqual([
      "Enable and validate at least one news source.",
      "Add the required draft-generation credential for openai.",
    ]);
  });

  it("keeps optional X publishing outside the blocker list", () => {
    expect(getBauSetupBlockers({
      sourceReady: true,
      providerReady: true,
      xWriteReady: false,
      health: "ok",
    })).toEqual([]);
  });

  it("shows the banner for thirty seconds", () => {
    expect(SETUP_BLOCKING_BANNER_DURATION_MS).toBe(30_000);
    expect(html).toContain('id="setupBlockingBanner"');
    expect(html).toContain('id="setupBlockingBannerItems"');
    expect(app).toContain("SETUP_BLOCKING_BANNER_DURATION_MS");
    expect(app).toContain('fetchJson("/system/setup-readiness"');
  });
});
