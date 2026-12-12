import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import vitestConfig from "../vitest.config.js";

describe("DEN-53 Vitest Quality CI coverage gate", () => {
  it("enforces >=85% line and statement coverage thresholds in vitest.config.ts", () => {
    const cov = vitestConfig.test?.coverage;
    assert.ok(cov, "vitest.config.ts must define test.coverage");
    expect(cov.provider).toBe("v8");
    const thresholds = cov.thresholds as { lines?: number; statements?: number } | undefined;
    assert.ok(thresholds, "vitest.config.ts must define coverage.thresholds");
    expect(thresholds.lines).toBeGreaterThanOrEqual(85);
    expect(thresholds.statements).toBeGreaterThanOrEqual(85);
  });

  it("executes vitest --coverage inside the Quality (Node 24 LTS) CI job", () => {
    const ciPath = path.resolve(process.cwd(), "..", ".github/workflows/ci.yml");
    const ciContent = fs.readFileSync(ciPath, "utf8");
    const pkgContent = fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8");
    const pkg = JSON.parse(pkgContent) as { scripts?: Record<string, string> };

    const runsCoverageInCi =
      ciContent.includes("npm test -- --coverage")
      || ciContent.includes("vitest run --coverage")
      || (ciContent.includes("npm run test:coverage") && String(pkg.scripts?.["test:coverage"] || "").includes("--coverage"));
    expect(runsCoverageInCi).toBe(true);
  });
});
