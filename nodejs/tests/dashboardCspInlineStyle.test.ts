import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The dashboard is served with CSP `style-src 'self'`; any inline style attribute is
// blocked by the browser and fails the Journey Gate smoke (console.error).
const dashboardDir = join(__dirname, "..", "public", "dashboard");

describe("dashboard CSP: no inline styles", () => {
  it("index.html has no style= attributes or <style> blocks", () => {
    const html = readFileSync(join(dashboardDir, "index.html"), "utf8");
    expect(html.match(/\sstyle\s*=/gi) ?? []).toEqual([]);
    expect(html.match(/<style[\s>]/gi) ?? []).toEqual([]);
  });

  it("the media pipeline settings panel is styled from style.css", () => {
    const html = readFileSync(join(dashboardDir, "index.html"), "utf8");
    const css = readFileSync(join(dashboardDir, "style.css"), "utf8");
    expect(html).toMatch(/<pre id="mediaPipelineSettings" class="[^"]*\bmedia-pipeline-settings\b/);
    expect(css).toMatch(/\.media-pipeline-settings\s*\{[^}]*max-height:\s*16rem[^}]*overflow:\s*auto/);
  });
});
