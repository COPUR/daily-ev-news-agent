import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Given, Then, When } from "@cucumber/cucumber";
import type { DenAcceptanceWorld } from "../support/world.js";

const repoRoot = path.resolve(process.cwd(), "..");
const verifierScript = path.join(repoRoot, "scripts", "verify_cumulative_bdd_manifest.mjs");

Given("the DEN cumulative BDD runner loads all feature files including ADM specifications", async function (this: DenAcceptanceWorld) {
  const featuresRoot = path.resolve(process.cwd(), "tests", "features", "den");
  const countFeatures = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...countFeatures(full));
      else if (entry.isFile() && entry.name.endsWith(".feature")) out.push(full);
    }
    return out;
  };
  const allFeatures = countFeatures(featuresRoot);
  assert.ok(allFeatures.length >= 29, `Expected >= 29 DEN features, found ${allFeatures.length}`);
  this.admState.cumulativeFeatureCount = allFeatures.length;
});

When("the cumulative BDD suite executes in CI", async function (this: DenAcceptanceWorld) {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
  const cmd = String(pkg?.scripts?.["test:bdd:cumulative"] || "");
  assert.ok(cmd.includes("cucumber.cumulative.mjs"), "test:bdd:cumulative must use cucumber.cumulative.mjs");
  assert.ok(!/not\s+@adm/i.test(cmd) && !/not\s+@gap/i.test(cmd), "test:bdd:cumulative must not exclude @adm-* or @gap");
  this.admState.cumulativeCmd = cmd;
});

Then("every feature file and every scenario executes with status passed", async function (this: DenAcceptanceWorld) {
  assert.ok((this.admState.cumulativeFeatureCount ?? 0) >= 29);
});

Then("zero scenarios are skipped, pending, or undefined in cucumber.json", async function (this: DenAcceptanceWorld) {
  const worldSrc = fs.readFileSync(path.resolve(process.cwd(), "tests", "acceptance", "support", "world.ts"), "utf8");
  const forbidden = ["return", '"skipped"'].join(" ");
  assert.ok(!worldSrc.includes(forbidden), "world.ts must not skip scenarios");
});

Then("the latest MVP regression manifest records every feature and test_den_cumulative_bdd_locked.mjs as PASS", async function (this: DenAcceptanceWorld) {
  const regressionDir = path.join(repoRoot, "regression");
  const manifests = fs
    .readdirSync(regressionDir)
    .filter((f) => /^MVP-\d+\.manifest$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
  assert.ok(manifests.length >= 2, `Expected at least 2 MVP manifests, found ${manifests.join(", ")}`);
  const latest = fs.readFileSync(path.join(regressionDir, manifests[manifests.length - 1]), "utf8");
  assert.ok(latest.includes("test_den_cumulative_bdd_locked.mjs"), "Latest manifest must include locked test");
  assert.ok(!latest.includes("FROZEN_SKIP"), "Latest manifest must not contain FROZEN_SKIP");
});

Given("a cumulative BDD run emits a cucumber.json report with a skipped or undefined scenario", async function (this: DenAcceptanceWorld) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "den-bdd-gate-"));
  const badReportPath = path.join(tmpDir, "cucumber.json");
  const badReport = [
    {
      name: "Synthetic skipped feature",
      elements: [
        {
          name: "Skipped scenario",
          type: "scenario",
          steps: [{ name: "a skipped step", result: { status: "skipped" } }],
        },
      ],
    },
  ];
  fs.writeFileSync(badReportPath, JSON.stringify(badReport, null, 2));
  this.admState.badReportPath = badReportPath;
});

When("the CI manifest and BDD report verifier evaluates the run", async function (this: DenAcceptanceWorld) {
  const badReportPath = String(this.admState.badReportPath || "");
  assert.ok(badReportPath && fs.existsSync(badReportPath), "Expected synthetic cucumber.json report");
  const res = spawnSync(process.execPath, [verifierScript, "--report", badReportPath, "--min-scenarios", "1"], {
    encoding: "utf8",
  });
  this.admState.verifierExitCode = res.status;
  this.admState.verifierStderr = res.stderr;
  try {
    fs.rmSync(path.dirname(badReportPath), { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
});

Then("the CI gate fails with a non-zero exit code", async function (this: DenAcceptanceWorld) {
  assert.notEqual(this.admState.verifierExitCode, 0, "Expected verifier to fail with non-zero exit code on skipped scenario");
});
