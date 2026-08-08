import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dashboardSource = readFileSync(new URL("../public/dashboard/app.js", import.meta.url), "utf8");

describe("dashboard opaque article identities", () => {
  it("does not coerce article action identities to numbers", () => {
    expect(dashboardSource).toContain("function normalizeOpaqueId(value)");
    expect(dashboardSource).not.toMatch(/Number\(button\.getAttribute\("data-open-(?:article|original|local-llm)"\)\)/);
    expect(dashboardSource).not.toMatch(/articleIdRaw\s*\?\s*Number\(articleIdRaw\)/);
    expect(dashboardSource).not.toMatch(/Number\(article\?\.article_id/);
  });

  it("preserves ObjectId-shaped values in Localize/Chat handlers", () => {
    expect(dashboardSource).toMatch(/data-open-local-llm[\s\S]{0,800}normalizeOpaqueId\(button\.getAttribute\("data-open-local-llm"\)\)/);
    expect(dashboardSource).toContain("state.selectedLocalLlmArticleId = normalizedArticleId");
    expect(dashboardSource).toMatch(/body: JSON\.stringify\(\{[\s\S]{0,120}articleId,/);
  });
});
