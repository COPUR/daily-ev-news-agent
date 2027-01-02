import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Given, Then, When } from "@cucumber/cucumber";
import type { DenAcceptanceWorld } from "../support/world.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const DEP_GUARDRAIL_SCRIPT = path.join(REPO_ROOT, "scripts", "check_dependency_guardrails.mjs");

type LockfilePackageMap = Record<string, { version?: string }>;

type LockfileMinimumReport = {
  errors: string[];
  checked: Record<string, { override: string | null; minimum: string; resolvedVersions: string[] }>;
};

type DepGuardrailModule = {
  evaluateLockfileMinimumVersions?: (
    overrides: Record<string, string>,
    lockPackages: LockfilePackageMap,
    minimumVersions: Record<string, string>,
  ) => LockfileMinimumReport;
};

type Den207State = {
  pkgJson: { overrides?: Record<string, string> };
  lockPackages: LockfilePackageMap;
  realReport: LockfileMinimumReport | null;
  syntheticSnapshots: Array<{
    label: string;
    overrides: Record<string, string>;
    packages: LockfilePackageMap;
  }>;
  syntheticResults: Array<{ label: string; report: LockfileMinimumReport }>;
  guardrailOutputs: Array<{ script: string; status: number | null; stdout: string; stderr: string }>;
};

const states = new WeakMap<DenAcceptanceWorld, Den207State>();

function getState(world: DenAcceptanceWorld): Den207State {
  let state = states.get(world);
  if (!state) {
    state = {
      pkgJson: {},
      lockPackages: {},
      realReport: null,
      syntheticSnapshots: [],
      syntheticResults: [],
      guardrailOutputs: [],
    };
    states.set(world, state);
  }
  return state;
}

async function loadEvaluator() {
  const mod = (await import(pathToFileURL(DEP_GUARDRAIL_SCRIPT).href)) as DepGuardrailModule;
  assert.equal(
    typeof mod.evaluateLockfileMinimumVersions,
    "function",
    "scripts/check_dependency_guardrails.mjs must export evaluateLockfileMinimumVersions",
  );
  return mod.evaluateLockfileMinimumVersions!;
}

const MINIMUM_PATCHED_VERSIONS: Record<string, string> = {
  ws: "8.23.4",
  glob: "15.0.14",
  minimatch: "11.0.33",
};

Given("the DEN Node.js package manifest and lockfile under {string}", function (workspaceRel: string) {
  const state = getState(this as DenAcceptanceWorld);
  const targetDir = path.join(REPO_ROOT, workspaceRel);
  state.pkgJson = JSON.parse(fs.readFileSync(path.join(targetDir, "package.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.join(targetDir, "package-lock.json"), "utf8")) as {
    packages?: LockfilePackageMap;
  };
  state.lockPackages = lock.packages || {};
});

When(
  'every resolved "ws", "glob", and "minimatch" lockfile entry is inspected against minimum patched versions',
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    const evaluateLockfileMinimumVersions = await loadEvaluator();
    state.realReport = evaluateLockfileMinimumVersions(
      state.pkgJson.overrides || {},
      state.lockPackages,
      MINIMUM_PATCHED_VERSIONS,
    );
  },
);

Then(
  'every "ws" entry is at least {string}, every "glob" entry is at least {string}, and every "minimatch" entry is at least {string}',
  async function (wsMin: string, globMin: string, minimatchMin: string) {
    const state = getState(this as DenAcceptanceWorld);
    const evaluateLockfileMinimumVersions = await loadEvaluator();
    assert.ok(state.realReport, "Expected realReport from When step");
    assert.deepEqual(state.realReport.errors, [], `Default floor errors: ${JSON.stringify(state.realReport.errors)}`);

    const report = evaluateLockfileMinimumVersions(state.pkgJson.overrides || {}, state.lockPackages, {
      ws: wsMin,
      glob: globMin,
      minimatch: minimatchMin,
    });
    assert.deepEqual(report.errors, [], `Found vulnerable lockfile resolutions: ${JSON.stringify(report.errors)}`);
    for (const pkg of ["ws", "glob", "minimatch"]) {
      assert.ok(
        (report.checked[pkg]?.resolvedVersions.length ?? 0) >= 1,
        `Expected at least one resolved lockfile entry for ${pkg}`,
      );
    }
  },
);

Then("the declared overrides in {string} enforce those minimum patched versions", async function (manifestRel: string) {
  const state = getState(this as DenAcceptanceWorld);
  const evaluateLockfileMinimumVersions = await loadEvaluator();
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, manifestRel), "utf8")) as {
    overrides?: Record<string, string>;
  };
  const report = evaluateLockfileMinimumVersions(
    pkg.overrides || {},
    state.lockPackages,
    MINIMUM_PATCHED_VERSIONS,
  );
  assert.deepEqual(report.errors, [], `Override verification failed: ${JSON.stringify(report.errors)}`);
});

Given(
  'synthetic lockfile snapshots containing vulnerable "ws@8.23.1" and "glob@14.0.9" resolutions',
  function () {
    const state = getState(this as DenAcceptanceWorld);
    state.syntheticSnapshots = [
      {
        label: "vulnerable-ws",
        overrides: { ws: "8.23.1", glob: "^15.0.21", minimatch: "^11.0.33" },
        packages: {
          "node_modules/ws": { version: "8.23.1" },
          "node_modules/glob": { version: "15.0.21" },
          "node_modules/minimatch": { version: "11.0.33" },
        },
      },
      {
        label: "vulnerable-glob-and-empty-ws",
        overrides: { ws: "8.23.4", glob: "^14.0.9", minimatch: "^11.0.33" },
        packages: {
          "node_modules/glob": { version: "14.0.9" },
          "node_modules/minimatch": { version: "11.0.33" },
        },
      },
    ];
  },
);

When("the lockfile minimum-version policy evaluates each synthetic snapshot", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const evaluateLockfileMinimumVersions = await loadEvaluator();
  state.syntheticResults = state.syntheticSnapshots.map((snapshot) => ({
    label: snapshot.label,
    report: evaluateLockfileMinimumVersions(snapshot.overrides, snapshot.packages, MINIMUM_PATCHED_VERSIONS),
  }));
});

Then("every vulnerable snapshot is rejected with explicit package and version violation details", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.syntheticResults.length, 2);
  for (const res of state.syntheticResults) {
    assert.ok(res.report.errors.length > 0, `Expected violations for ${res.label}`);
  }
  assert.ok(state.syntheticResults[0]!.report.errors.some((err) => err.includes("ws") && err.includes("8.23.1")));
  assert.ok(state.syntheticResults[1]!.report.errors.some((err) => err.includes("glob") && err.includes("14.0.9")));
  assert.ok(state.syntheticResults[1]!.report.errors.some((err) => err.includes("ws") && err.includes("missing")));
});

Given("the patched dependency overrides in {string} and {string}", function (pkgRel: string, lockRel: string) {
  const state = getState(this as DenAcceptanceWorld);
  state.pkgJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, pkgRel), "utf8"));
  assert.ok(state.pkgJson.overrides && Object.keys(state.pkgJson.overrides).length > 0);
  assert.ok(fs.existsSync(path.join(REPO_ROOT, lockRel)));
});

When("the repository dependency and supply-chain guardrails execute", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.guardrailOutputs = [
    "scripts/check_dependency_guardrails.mjs",
    "scripts/check_supply_chain_guardrails.mjs",
  ].map((script) => {
    const res = spawnSync("node", [path.join(REPO_ROOT, script)], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    return {
      script,
      status: res.status,
      stdout: String(res.stdout || ""),
      stderr: String(res.stderr || ""),
    };
  });
});

Then("both guardrails pass with zero violations and no undeclared runtime dependencies", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.guardrailOutputs.length, 2);
  for (const out of state.guardrailOutputs) {
    assert.equal(out.status, 0, `${out.script} failed:\n${out.stderr || out.stdout}`);
  }
});
