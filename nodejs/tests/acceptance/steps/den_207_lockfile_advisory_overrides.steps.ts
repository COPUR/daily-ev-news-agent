import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Given, Then, When } from "@cucumber/cucumber";
import type { DenAcceptanceWorld } from "../support/world.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const NODE_DIR = path.join(REPO_ROOT, "nodejs");

type LockfilePackageMap = Record<string, { version?: string }>;

type LockfilePolicyViolation = {
  pkg: string;
  key: string;
  actual: string;
  minimum: string;
};

type Den207State = {
  pkgJson: { overrides?: Record<string, string> };
  lockPackages: LockfilePackageMap;
  realViolations: LockfilePolicyViolation[];
  syntheticSnapshots: Array<{ label: string; packages: LockfilePackageMap }>;
  syntheticResults: Array<{ label: string; violations: LockfilePolicyViolation[] }>;
  guardrailOutputs: Array<{ script: string; status: number | null; stdout: string; stderr: string }>;
};

const states = new WeakMap<DenAcceptanceWorld, Den207State>();

function getState(world: DenAcceptanceWorld): Den207State {
  let state = states.get(world);
  if (!state) {
    state = {
      pkgJson: {},
      lockPackages: {},
      realViolations: [],
      syntheticSnapshots: [],
      syntheticResults: [],
      guardrailOutputs: [],
    };
    states.set(world, state);
  }
  return state;
}

function parseSemverTuple(raw: string): [number, number, number] {
  const cleaned = String(raw || "").trim().replace(/^[\^~>=<\s]+/, "");
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)/);
  assert.ok(match, `Invalid semver string: "${raw}"`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isAtLeastSemver(actual: string, minimum: string): boolean {
  const [aMaj, aMin, aPat] = parseSemverTuple(actual);
  const [mMaj, mMin, mPat] = parseSemverTuple(minimum);
  if (aMaj !== mMaj) return aMaj > mMaj;
  if (aMin !== mMin) return aMin > mMin;
  return aPat >= mPat;
}

function evaluateLockfileMinimums(
  packages: LockfilePackageMap,
  minimums: Record<string, string>,
): LockfilePolicyViolation[] {
  const violations: LockfilePolicyViolation[] = [];
  for (const [key, entry] of Object.entries(packages)) {
    const version = String(entry?.version || "").trim();
    if (!version) continue;
    for (const [pkg, minimum] of Object.entries(minimums)) {
      if (key === `node_modules/${pkg}` || key.endsWith(`/node_modules/${pkg}`)) {
        if (!isAtLeastSemver(version, minimum)) {
          violations.push({ pkg, key, actual: version, minimum });
        }
      }
    }
  }
  return violations;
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
  function () {
    const state = getState(this as DenAcceptanceWorld);
    state.realViolations = evaluateLockfileMinimums(state.lockPackages, MINIMUM_PATCHED_VERSIONS);
  },
);

Then(
  'every "ws" entry is at least {string}, every "glob" entry is at least {string}, and every "minimatch" entry is at least {string}',
  function (wsMin: string, globMin: string, minimatchMin: string) {
    const state = getState(this as DenAcceptanceWorld);
    const violations = evaluateLockfileMinimums(state.lockPackages, {
      ws: wsMin,
      glob: globMin,
      minimatch: minimatchMin,
    });
    assert.deepEqual(violations, [], `Found vulnerable lockfile resolutions: ${JSON.stringify(violations)}`);
  },
);

Then("the declared overrides in {string} enforce those minimum patched versions", function (manifestRel: string) {
  const state = getState(this as DenAcceptanceWorld);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, manifestRel), "utf8")) as {
    overrides?: Record<string, string>;
  };
  const overrides = pkg.overrides || state.pkgJson.overrides || {};
  assert.ok(overrides.ws && isAtLeastSemver(overrides.ws, "8.23.4"), `Expected overrides.ws >= 8.23.4, got ${overrides.ws}`);
  assert.ok(overrides.glob && isAtLeastSemver(overrides.glob, "15.0.14"), `Expected overrides.glob >= 15.0.14, got ${overrides.glob}`);
  assert.ok(
    overrides.minimatch && isAtLeastSemver(overrides.minimatch, "11.0.33"),
    `Expected overrides.minimatch >= 11.0.33, got ${overrides.minimatch}`,
  );
});

Given(
  'synthetic lockfile snapshots containing vulnerable "ws@8.23.1" and "glob@14.0.9" resolutions',
  function () {
    const state = getState(this as DenAcceptanceWorld);
    state.syntheticSnapshots = [
      { label: "vulnerable-ws", packages: { "node_modules/ws": { version: "8.23.1" } } },
      { label: "vulnerable-glob", packages: { "node_modules/glob": { version: "14.0.9" } } },
    ];
  },
);

When("the lockfile minimum-version policy evaluates each synthetic snapshot", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.syntheticResults = state.syntheticSnapshots.map((snapshot) => ({
    label: snapshot.label,
    violations: evaluateLockfileMinimums(snapshot.packages, MINIMUM_PATCHED_VERSIONS),
  }));
});

Then("every vulnerable snapshot is rejected with explicit package and version violation details", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.syntheticResults.length, 2);
  for (const res of state.syntheticResults) {
    assert.ok(res.violations.length > 0, `Expected violations for ${res.label}`);
    assert.ok(res.violations[0]?.pkg && res.violations[0]?.actual && res.violations[0]?.minimum);
  }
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
