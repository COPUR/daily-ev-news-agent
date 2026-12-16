import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import { evaluateArchitectureBoundaries } from "../../../../scripts/check_architecture_boundaries.mjs";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den33State = {
  config: Record<string, unknown> | null;
  cleanErrors: string[];
  violationErrors: string[];
  cycleCount: number;
  repoOwnershipCount: number;
  modelViolationCount: number;
};

const states = new WeakMap<DenAcceptanceWorld, Den33State>();

function getState(world: DenAcceptanceWorld): Den33State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den33State = {
    config: null,
    cleanErrors: [],
    violationErrors: [],
    cycleCount: 0,
    repoOwnershipCount: 0,
    modelViolationCount: 0,
  };
  states.set(world, created);
  return created;
}

Given("the repository architecture boundary configuration is loaded", function () {
  const state = getState(this as DenAcceptanceWorld);
  const configPath = path.resolve(process.cwd(), "config", "architecture-boundaries.json");
  state.config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
});

When("the coupling fitness evaluator scans clean bounded-context imports alongside synthetic cycle, model leak, and cross-context repository violations", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.config);

  const cleanResult = evaluateArchitectureBoundaries();
  state.cleanErrors = cleanResult.errors;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "den33-bdd-"));
  const files: Record<string, string> = {
    "nodejs/src/infrastructure/mongodb/models.ts": `export const SourceModel = {};\n`,
    "nodejs/src/infrastructure/mongodb/socialVaultRepository.ts": `export class MongoSocialVaultRepository {}\n`,
    "nodejs/src/services/a.ts": `import { b } from "./b.js"; export const a = () => b();\n`,
    "nodejs/src/services/b.ts": `import { a } from "./a.js"; export const b = () => a();\n`,
    "nodejs/src/routes/leakingRoute.ts": `import { SourceModel } from "../infrastructure/mongodb/models.js"; export const r = SourceModel;\n`,
    "nodejs/src/services/newsletter/bad.ts": `import { MongoSocialVaultRepository } from "../../infrastructure/mongodb/socialVaultRepository.js"; export const n = MongoSocialVaultRepository;\n`,
  };
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(tmpRoot, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf-8");
    }
    const violationResult = evaluateArchitectureBoundaries({
      rootDir: tmpRoot,
      srcDir: path.join(tmpRoot, "nodejs", "src"),
      config: state.config,
    });
    state.violationErrors = violationResult.errors;
    state.cycleCount = violationResult.summary.importCycleViolationCount;
    state.repoOwnershipCount = violationResult.summary.repositoryOwnershipViolationCount;
    state.modelViolationCount = violationResult.summary.crossDomainViolationCount;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

Then("clean bounded-context imports pass without error", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.deepEqual(state.cleanErrors, []);
});

Then("synthetic cycle, direct model import, and cross-context repository violations are reported cleanly", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.cycleCount >= 1);
  assert.ok(state.repoOwnershipCount >= 1);
  assert.ok(state.modelViolationCount >= 1);
  assert.ok(state.violationErrors.some((e) => e.includes("leakingRoute.ts")));
  assert.ok(state.violationErrors.some((e) => e.includes("newsletter/bad.ts")));
});
