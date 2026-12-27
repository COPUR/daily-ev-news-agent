#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const args = {
    report: path.join(repoRoot, "nodejs", "reports", "cucumber.json"),
    manifest: "",
    minScenarios: 66,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--report" && argv[i + 1]) {
      args.report = path.resolve(argv[++i]);
    } else if (argv[i] === "--manifest" && argv[i + 1]) {
      args.manifest = path.resolve(argv[++i]);
    } else if (argv[i] === "--min-scenarios" && argv[i + 1]) {
      args.minScenarios = Number(argv[++i]);
    }
  }
  return args;
}

function collectFiles(dir, predicate) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full, predicate));
    } else if (entry.isFile() && predicate(full)) {
      results.push(full);
    }
  }
  return results.sort();
}

export function verifyCucumberReport(reportPath, { minScenarios = 66 } = {}) {
  const errors = [];
  if (!fs.existsSync(reportPath)) {
    return {
      ok: false,
      errors: [`[BLOCKER][RULE-GATE-03] Missing Cucumber JSON report: ${path.basename(reportPath)}`],
      stats: { features: 0, scenarios: 0, passed: 0, skipped: 0, pending: 0, undefinedSteps: 0, failed: 0 },
    };
  }
  let features;
  try {
    features = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      errors: [`[BLOCKER][RULE-GATE-03] Invalid JSON in ${path.basename(reportPath)}: ${err.message}`],
      stats: { features: 0, scenarios: 0, passed: 0, skipped: 0, pending: 0, undefinedSteps: 0, failed: 0 },
    };
  }
  if (!Array.isArray(features) || features.length === 0) {
    errors.push("[BLOCKER][RULE-GATE-03] cucumber.json contains no executed features");
  }

  let scenarios = 0;
  let passed = 0;
  let skipped = 0;
  let pending = 0;
  let undefinedSteps = 0;
  let failed = 0;

  for (const feat of Array.isArray(features) ? features : []) {
    const elements = Array.isArray(feat?.elements) ? feat.elements : [];
    for (const el of elements) {
      if (el?.type === "background") continue;
      scenarios += 1;
      const steps = Array.isArray(el?.steps) ? el.steps : [];
      let scenarioPassed = true;
      for (const step of steps) {
        const status = String(step?.result?.status || "undefined").toLowerCase();
        if (status === "passed") continue;
        scenarioPassed = false;
        if (status === "skipped") skipped += 1;
        else if (status === "pending") pending += 1;
        else if (status === "undefined" || status === "ambiguous") undefinedSteps += 1;
        else failed += 1;
      }
      if (scenarioPassed && steps.length > 0) {
        passed += 1;
      }
    }
  }

  if (scenarios < minScenarios) {
    errors.push(`[BLOCKER][RULE-GATE-03] Expected at least ${minScenarios} executed scenarios in cucumber.json, found ${scenarios}`);
  }
  if (skipped > 0) {
    errors.push(`[BLOCKER][RULE-GATE-02] Found ${skipped} skipped steps/scenarios in cucumber.json (must be 0)`);
  }
  if (pending > 0) {
    errors.push(`[BLOCKER][RULE-GATE-02] Found ${pending} pending steps/scenarios in cucumber.json (must be 0)`);
  }
  if (undefinedSteps > 0) {
    errors.push(`[BLOCKER][RULE-GATE-02] Found ${undefinedSteps} undefined/ambiguous steps in cucumber.json (must be 0)`);
  }
  if (failed > 0) {
    errors.push(`[BLOCKER][RULE-GATE-03] Found ${failed} failed steps/scenarios in cucumber.json (must be 0)`);
  }

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      features: Array.isArray(features) ? features.length : 0,
      scenarios,
      passed,
      skipped,
      pending,
      undefinedSteps,
      failed,
    },
  };
}

export function verifyRegressionManifest(manifestPath) {
  const errors = [];
  const regressionDir = path.join(repoRoot, "regression");
  const manifests = fs.existsSync(regressionDir)
    ? fs
        .readdirSync(regressionDir)
        .filter((name) => /^MVP-\d+\.manifest$/.test(name))
        .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
    : [];

  if (!manifests.includes("MVP-2.manifest")) {
    errors.push("[BLOCKER][RULE-GATE-03] MVP-2.manifest must be preserved");
  }
  const targetManifest = manifestPath || (manifests.length > 0 ? path.join(regressionDir, manifests[manifests.length - 1]) : "");
  if (!targetManifest || !fs.existsSync(targetManifest)) {
    errors.push("[BLOCKER][RULE-GATE-03] Missing latest MVP regression manifest");
    return { ok: false, errors, manifestName: "" };
  }

  const manifestName = path.basename(targetManifest);
  const activeLines = fs
    .readFileSync(targetManifest, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  const body = activeLines.join("\n");

  if (/FROZEN_SKIP/.test(body)) {
    errors.push(`[BLOCKER][RULE-GATE-02] ${manifestName} contains FROZEN_SKIP entries`);
  }
  if (/\|\s*(?:SKIP|FAIL|PENDING)\b/.test(body)) {
    errors.push(`[BLOCKER][RULE-GATE-02] ${manifestName} contains SKIP/FAIL/PENDING entries`);
  }

  const featuresRoot = path.join(repoRoot, "nodejs", "tests", "features", "den");
  const allFeatures = collectFiles(featuresRoot, (f) => f.endsWith(".feature"));
  const passLines = activeLines.filter((l) => /\|\s*PASS\s*$/.test(l));

  for (const feat of allFeatures) {
    const base = path.basename(feat);
    if (!passLines.some((l) => l.includes(base))) {
      errors.push(`[BLOCKER][RULE-GATE-03] ${manifestName} missing PASS entry for ${base}`);
    }
  }

  const featureScenarioPassLines = passLines.filter((l) => l.includes(".feature"));
  if (featureScenarioPassLines.length < 66) {
    errors.push(`[BLOCKER][RULE-GATE-03] ${manifestName} has ${featureScenarioPassLines.length} feature scenario PASS entries (expected >= 66)`);
  }

  if (!passLines.some((l) => l.includes("test_den_cumulative_bdd_locked.mjs"))) {
    errors.push(`[BLOCKER][RULE-GATE-03] ${manifestName} missing PASS entry for test_den_cumulative_bdd_locked.mjs`);
  }

  return { ok: errors.length === 0, errors, manifestName };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = parseArgs(process.argv.slice(2));
  const reportCheck = verifyCucumberReport(args.report, { minScenarios: args.minScenarios });
  const manifestCheck = verifyRegressionManifest(args.manifest);
  const allErrors = [...reportCheck.errors, ...manifestCheck.errors];
  if (allErrors.length > 0) {
    for (const err of allErrors) {
      console.error(err);
    }
    process.exit(1);
  }
  console.log(
    `Cumulative BDD and manifest verification passed: ${reportCheck.stats.features} features, ${reportCheck.stats.scenarios} scenarios (0 skipped, 0 pending, 0 undefined, 0 failed), manifest ${manifestCheck.manifestName}`,
  );
}
