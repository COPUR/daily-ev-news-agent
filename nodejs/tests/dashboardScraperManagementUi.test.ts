import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const app = readFileSync(new URL("../public/dashboard/app.js", import.meta.url), "utf8");

describe("scraper management dashboard controllers", () => {
  it("binds dynamic proposal actions through one idempotent delegated controller", () => {
    expect(app).toContain("function bindScraperImprovementActions()");
    expect(app).toContain('root.addEventListener("click"');
    expect(app).toContain('target.closest("[data-open-proposal-trace]")');
    expect(app).toContain('target.closest("[data-proposal-decision]")');
    expect(app).not.toMatch(/root\.querySelectorAll\("button\[data-proposal-decision\]"\)\.forEach/);
    expect(app).not.toMatch(/root\.querySelector\("button\[data-open-proposal-trace\]"\)\?\.addEventListener/);
  });

  it("reports refresh failures without leaving management controls busy", () => {
    expect(app).toContain('root?.setAttribute("aria-busy", "true")');
    expect(app).toContain('root?.setAttribute("aria-busy", "false")');
    expect(app).toContain("Proposal refresh failed.");
  });

  it("keeps source identities opaque in row and test-scrape controllers", () => {
    expect(app).toContain("normalizeOpaqueId(button.dataset.sourceId)");
    expect(app).toContain("normalizeOpaqueId(button.dataset.xId)");
    expect(app).toContain("...(sourceId ? { sourceId } : {})");
    expect(app).not.toContain("const sourceId = Number(button.dataset.sourceId)");
    expect(app).not.toContain("const sourceId = Number(button.dataset.xId)");
    expect(app).not.toContain("...(sourceId ? { sourceId: Number(sourceId) } : {})");
  });
});
