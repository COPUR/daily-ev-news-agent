import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const dashboardRoot = path.resolve(process.cwd(), "public/dashboard");

describe("dashboard trace explorer", () => {
  it("exposes run inspection and explicit sandbox-only human decisions", () => {
    const html = fs.readFileSync(path.join(dashboardRoot, "index.html"), "utf8");
    const app = fs.readFileSync(path.join(dashboardRoot, "app.js"), "utf8");
    const css = fs.readFileSync(path.join(dashboardRoot, "style.css"), "utf8");

    expect(html).toContain('id="runTraceModal"');
    expect(html).toContain('id="scraperImprovementProposals"');
    expect(app).toContain("/trace");
    expect(app).toContain("approved_for_sandbox");
    expect(app).toContain("does not deploy or hot-replace code");
    expect(css).toContain(".run-trace-timeline");
  });
});
