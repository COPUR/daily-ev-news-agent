import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateArchitectureBoundaries } from "../../scripts/check_architecture_boundaries.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CONFIG_PATH = path.join(REPO_ROOT, "nodejs", "config", "architecture-boundaries.json");

function loadBoundaryConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
}

function makeTempWorkspace(files: Record<string, string>) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "den33-coupling-"));
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(tmpRoot, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf-8");
  }
  return tmpRoot;
}

describe("DEN-33 Coupling fitness (cycles, cross-context repository imports, direct model coverage)", () => {
  it("passes the real repository scan within single-pass I/O budget and locks direct model/package policies", () => {
    const startedMs = Date.now();
    const result = evaluateArchitectureBoundaries();
    const elapsedMs = Date.now() - startedMs;

    expect(result.errors).toEqual([]);
    expect(result.summary.crossDomainViolationCount).toBe(0);
    expect(result.summary.importCycleViolationCount).toBe(0);
    expect(result.summary.packageImportPolicyViolationCount).toBe(0);
    expect(result.summary.repositoryOwnershipViolationCount).toBe(0);
    expect(result.summary.scannedFilesReadCount).toBe(result.summary.scannedFileCount);
    expect(elapsedMs).toBeLessThan(5000);

    const config = loadBoundaryConfig();
    const pkgNames = (config.packageImportPolicies ?? []).map((p: { packageName: string }) => p.packageName);
    expect(pkgNames).toContain("mongoose");
    expect(pkgNames).toContain("mongodb");
  });

  it("rejects configured import cycles unless explicitly allowlisted", () => {
    const config = loadBoundaryConfig();
    const tmpRoot = makeTempWorkspace({
      "nodejs/src/services/ctxAlpha.ts": `import { beta } from "./ctxBeta.js";\nexport const alpha = () => beta();\n`,
      "nodejs/src/services/ctxBeta.ts": `import { alpha } from "./ctxAlpha.js";\nexport const beta = () => alpha();\n`,
    });
    try {
      const result = evaluateArchitectureBoundaries({
        rootDir: tmpRoot,
        srcDir: path.join(tmpRoot, "nodejs", "src"),
        config,
      });
      expect(result.summary.importCycleViolationCount).toBeGreaterThanOrEqual(1);
      expect(result.errors.some((e: string) => e.includes("Import cycle detected"))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("rejects new direct Mongoose/MongoDB and models.ts imports outside infrastructure/legacy allowlist", () => {
    const config = loadBoundaryConfig();
    const tmpRoot = makeTempWorkspace({
      "nodejs/src/infrastructure/mongodb/models.ts": `export const ArticleModel = {};\n`,
      "nodejs/src/routes/newUnboundedRoute.ts": `import mongoose from "mongoose";\nimport { ArticleModel } from "../infrastructure/mongodb/models.js";\nexport const x = [mongoose, ArticleModel];\n`,
      "nodejs/src/services/newContext/feature.ts": `import { ArticleModel } from "../../infrastructure/mongodb/models.js";\nexport const y = ArticleModel;\n`,
    });
    try {
      const result = evaluateArchitectureBoundaries({
        rootDir: tmpRoot,
        srcDir: path.join(tmpRoot, "nodejs", "src"),
        config,
      });
      expect(result.summary.packageImportPolicyViolationCount).toBeGreaterThanOrEqual(1);
      expect(result.summary.crossDomainViolationCount).toBeGreaterThanOrEqual(2);
      expect(result.errors.some((e: string) => e.includes("newUnboundedRoute.ts"))).toBe(true);
      expect(result.errors.some((e: string) => e.includes("newContext/feature.ts"))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("rejects cross-context repository imports while permitting each bounded context's own composition barrel", () => {
    const config = loadBoundaryConfig();
    const tmpRoot = makeTempWorkspace({
      "nodejs/src/infrastructure/mongodb/socialVaultRepository.ts": `export class MongoSocialVaultRepository {}\n`,
      "nodejs/src/services/socialVault/index.ts": `export { MongoSocialVaultRepository } from "../../infrastructure/mongodb/socialVaultRepository.js";\n`,
      "nodejs/src/services/publishing/badCrossContext.ts": `import { MongoSocialVaultRepository } from "../../infrastructure/mongodb/socialVaultRepository.js";\nexport const bad = MongoSocialVaultRepository;\n`,
    });
    try {
      const result = evaluateArchitectureBoundaries({
        rootDir: tmpRoot,
        srcDir: path.join(tmpRoot, "nodejs", "src"),
        config,
      });
      expect(result.summary.repositoryOwnershipViolationCount).toBe(1);
      expect(result.errors.some((e: string) => e.includes("badCrossContext.ts ->"))).toBe(true);
      expect(result.errors.some((e: string) => e.includes("socialVault/index.ts ->"))).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
