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
    expect(html).toContain('id="scraperImprovementRefreshStatus"');
    expect(app).toContain("/trace");
    expect(app).toContain('cache: "no-store"');
    expect(app).toContain("scraperImprovementLatestRunId");
    expect(app).toContain("Open latest run in Trace Explorer");
    expect(app).toContain('button.textContent = "Refreshing..."');
    expect(app).toContain("proposal.governance");
    expect(app).toContain("Tool authority:");
    expect(app).toContain("proposal-governance-checks");
    expect(app).toContain("scraper-workflow-overview");
    expect(app).toContain("proposal-workflow-rail");
    expect(app).toContain("Testing specification");
    expect(app).toContain("Sandbox executor unavailable");
    expect(app).toContain("Deployment blocked");
    expect(app).toContain("Source intent preserved");
    expect(app).toContain("Authorized egress review allowed");
    expect(app).toContain("Qwen proposal-only");
    expect(app).toContain("Implementation request queue enabled");
    expect(app).toContain("Broker dispatch");
    expect(app).toContain("Implementation queued");
    expect(app).toContain("Approve &amp; queue implementation");
    expect(app).toContain("No second Qwen review after a human decision");
    expect(app).toContain("Deterministic scope and integrity checks still apply");
    expect(app).toContain("Fixed operator-approved VPN/proxy paths may be proposed for human review");
    expect(app).toContain("Rotation and access-control bypass remain prohibited");
    expect(app).toContain("source-continuity-guard");
    expect(app).toContain("approved_for_sandbox");
    expect(app).toContain("No second Qwen review will run; deployment remains separate");
    expect(css).toContain(".run-trace-timeline");
    expect(css).toContain(".proposal-empty-state");
    expect(css).toContain(".proposal-governance");
    expect(css).toContain(".proposal-workflow-rail");
    expect(css).toContain(".proposal-testing-spec");
    expect(css).toContain(".source-continuity-guard");
    expect(css).toMatch(/\.proposal-card\s*\{[^}]*min-width:\s*0;/s);
    expect(css).toMatch(/\.proposal-workflow-rail\s*\{[^}]*max-width:\s*100%;/s);
  });
});
