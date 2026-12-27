/**
 * Locked acceptance test (DEN-128 / PR #96 branch-naming fix):
 * Deliver DEN-126 from a convention-compliant branch without changing,
 * relaxing, or skipping check_branch_naming.mjs or ci.yml.
 *
 * Copy byte-for-byte into the locked tests suite with mode 0444.
 * Never edit, delete, skip, or weaken this file.
 *
 * Active branch resolution contract (deterministic in CI and locally):
 *   1. If GITHUB_HEAD_REF is unset/empty and GITHUB_REF starts with "refs/tags/",
 *      verify check_branch_naming.mjs exits 0 with the tag-ref skip message.
 *   2. Else if GITHUB_HEAD_REF is set (non-empty after trim), use it (CI PR path).
 *   3. Else if GITHUB_REF_NAME is set (non-empty after trim) and GITHUB_REF does
 *      not start with "refs/pull/", use it (CI push/branch path).
 *   4. Else query `git symbolic-ref --quiet --short HEAD` in the repo root (local
 *      checked-out branch outside CI).
 *   5. Else (detached HEAD or no git branch context outside CI with no env var),
 *      fail closed so the check can never silently pass or skip.
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const EXPECTED_CHECKER_SHA256 =
  "a3d19ee9956642081909e321c783f23470e7e24eb07f8e46b2f1f2e414de1eab";
const EXPECTED_DEN126_LOCKED_SHA256 =
  "1a27be4af8a72b33521e7fcc9e64b96a47ab79f27234231258cfc24022be0abe";
const DEN126_LOCKED_FILENAME = "test_den_cumulative_bdd_locked.mjs";
const THIS_LOCKED_FILENAME = "test_den126_branch_naming_fix_locked.mjs";
const DEN126_FEATURE_FILENAME = "32_den_cumulative_bdd_all_features.feature";
const ALLOWED_PREFIXES = [
  "feature/",
  "bugfix/",
  "hotfix/",
  "release/",
  "chore/",
  "docs/",
  "refactor/",
  "test/",
  "codex/",
  "dependabot/",
  "deploy/",
];

function locateRepoRoot() {
  const startDirs = [
    path.dirname(fileURLToPath(import.meta.url)),
    process.cwd(),
  ];
  for (const start of startDirs) {
    let cur = path.resolve(start);
    while (true) {
      if (
        fs.existsSync(path.join(cur, "scripts", "check_branch_naming.mjs")) &&
        fs.existsSync(path.join(cur, "nodejs", "package.json")) &&
        fs.existsSync(path.join(cur, "regression")) &&
        fs.existsSync(path.join(cur, ".github", "workflows", "ci.yml"))
      ) {
        return cur;
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        break;
      }
      cur = parent;
    }
  }
  throw new Error("Unable to locate repository root from locked test");
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function collectFiles(dir, predicate) {
  if (!fs.existsSync(dir)) {
    return [];
  }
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

function runChecker(checkerPath, envOverrides = {}, args = []) {
  const env = { ...process.env };
  delete env.GITHUB_HEAD_REF;
  delete env.GITHUB_REF_NAME;
  delete env.GITHUB_REF;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined || v === null) {
      delete env[k];
    } else {
      env[k] = String(v);
    }
  }
  return spawnSync(process.execPath, [checkerPath, ...args], {
    encoding: "utf8",
    env,
    timeout: 15000,
  });
}

function resolveActiveBranchContext(repoRoot) {
  const headRef = String(process.env.GITHUB_HEAD_REF || "").trim();
  const ref = String(process.env.GITHUB_REF || "").trim();
  const refName = String(process.env.GITHUB_REF_NAME || "").trim();

  if (!headRef && ref.startsWith("refs/tags/")) {
    return { kind: "tag", value: ref, source: "GITHUB_REF" };
  }
  if (headRef) {
    return { kind: "branch", value: headRef, source: "GITHUB_HEAD_REF" };
  }
  if (refName && !ref.startsWith("refs/pull/")) {
    return { kind: "branch", value: refName, source: "GITHUB_REF_NAME" };
  }

  const gitRes = spawnSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 10000,
  });
  if (gitRes.status === 0) {
    const gitBranch = String(gitRes.stdout || "").trim();
    if (gitBranch && gitBranch !== "HEAD") {
      return { kind: "branch", value: gitBranch, source: "git symbolic-ref HEAD" };
    }
  }

  return { kind: "unknown", value: "", source: "none" };
}

function extractYamlStepBlocks(yamlText) {
  const activeLines = yamlText
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !trimmed.startsWith("#");
    });

  const blocks = [];
  for (let i = 0; i < activeLines.length; i += 1) {
    const match = activeLines[i].match(/^(\s*)-\s+/);
    if (!match) {
      continue;
    }
    const baseIndent = match[1].length;
    const block = [activeLines[i]];
    let j = i + 1;
    while (j < activeLines.length) {
      const nextIndent = activeLines[j].length - activeLines[j].trimStart().length;
      if (nextIndent <= baseIndent) {
        break;
      }
      block.push(activeLines[j]);
      j += 1;
    }
    blocks.push(block);
  }
  return blocks;
}

const repoRoot = locateRepoRoot();
const checkerPath = path.join(repoRoot, "scripts", "check_branch_naming.mjs");
const ciPath = path.join(repoRoot, ".github", "workflows", "ci.yml");
const nodejsTestsDir = path.join(repoRoot, "nodejs", "tests");
const regressionDir = path.join(repoRoot, "regression");

test("check_branch_naming.mjs is present and byte-for-byte unchanged from master", () => {
  assert.ok(fs.existsSync(checkerPath), "Missing check_branch_naming.mjs");
  const actualSha = sha256File(checkerPath);
  assert.equal(
    actualSha,
    EXPECTED_CHECKER_SHA256,
    `check_branch_naming.mjs must not be modified (expected sha256 ${EXPECTED_CHECKER_SHA256}, got ${actualSha})`,
  );
});

test("check_branch_naming.mjs still rejects feat/ and malformed slugs while accepting allowed prefixes", () => {
  const rejectedLegacyPrBranch = runChecker(checkerPath, {
    GITHUB_HEAD_REF: "feat/den-126-cumulative-bdd-all-features",
  });
  assert.equal(
    rejectedLegacyPrBranch.status,
    1,
    'check_branch_naming.mjs must still reject "feat/den-126-cumulative-bdd-all-features"',
  );
  assert.match(
    rejectedLegacyPrBranch.stderr,
    /branch-naming: rejected branch "feat\/den-126-cumulative-bdd-all-features"/,
    "Expected rejection message for the PR #96 feat/ branch",
  );
  assert.doesNotMatch(
    rejectedLegacyPrBranch.stderr,
    /- prefixes:[^\n]*\bfeat\//,
    'Allowed prefixes must not include "feat/"',
  );

  const rejectedGenericFeat = runChecker(checkerPath, {
    GITHUB_HEAD_REF: "feat/sample-change",
  });
  assert.equal(
    rejectedGenericFeat.status,
    1,
    'check_branch_naming.mjs must reject arbitrary "feat/" branches',
  );

  for (const invalidBranch of ["feature/", "feature/DEN-126-UpperCase", "feature/bad slug"]) {
    const res = runChecker(checkerPath, { GITHUB_HEAD_REF: invalidBranch });
    assert.equal(
      res.status,
      1,
      `check_branch_naming.mjs must reject invalid branch "${invalidBranch}"`,
    );
  }

  const acceptedFixBranch = runChecker(checkerPath, {
    GITHUB_HEAD_REF: "feature/den-126-cumulative-bdd-all-features",
  });
  assert.equal(
    acceptedFixBranch.status,
    0,
    `Expected convention branch to pass checker, stderr: ${acceptedFixBranch.stderr}`,
  );
  assert.match(
    acceptedFixBranch.stdout,
    /branch-naming: accepted branch "feature\/den-126-cumulative-bdd-all-features"/,
  );
  assert.equal(acceptedFixBranch.stderr, "");

  const acceptedMaster = runChecker(checkerPath, { GITHUB_HEAD_REF: "master" });
  assert.equal(acceptedMaster.status, 0, "Expected exact branch master to pass checker");

  for (const prefix of ALLOWED_PREFIXES) {
    const candidate = `${prefix}den-126-check`;
    const res = runChecker(checkerPath, { GITHUB_HEAD_REF: candidate });
    assert.equal(
      res.status,
      0,
      `Expected allowed prefix branch "${candidate}" to pass checker, stderr: ${res.stderr}`,
    );
  }
});

test("active PR or checkout branch is accepted by the unchanged check_branch_naming.mjs", () => {
  const ctx = resolveActiveBranchContext(repoRoot);

  if (ctx.kind === "tag") {
    const tagRes = runChecker(checkerPath, { GITHUB_REF: ctx.value });
    assert.equal(
      tagRes.status,
      0,
      `Expected tag ref "${ctx.value}" to exit 0, stderr: ${tagRes.stderr}`,
    );
    assert.match(tagRes.stdout, /branch-naming: tag ref detected, skipping check/);
    return;
  }

  assert.equal(
    ctx.kind,
    "branch",
    "Unable to resolve active branch name (GITHUB_HEAD_REF and GITHUB_REF_NAME are unset and git HEAD is detached or unavailable). Check out a convention-compliant branch or set GITHUB_HEAD_REF.",
  );

  assert.ok(
    !ctx.value.startsWith("feat/"),
    `Active branch "${ctx.value}" (from ${ctx.source}) uses disallowed "feat/" prefix; deliver from a convention-compliant branch such as "feature/den-126-cumulative-bdd-all-features"`,
  );

  const res = runChecker(checkerPath, { GITHUB_HEAD_REF: ctx.value });
  assert.equal(
    res.status,
    0,
    `Active branch "${ctx.value}" (from ${ctx.source}) was rejected by check_branch_naming.mjs:\n${res.stderr}`,
  );
  assert.equal(
    res.stderr,
    "",
    `Unexpected stderr from check_branch_naming.mjs for "${ctx.value}": ${res.stderr}`,
  );
  assert.ok(
    res.stdout.includes(`branch-naming: accepted branch "${ctx.value}"`),
    `Expected acceptance message for "${ctx.value}", got: ${res.stdout}`,
  );
});

test("ci.yml enforces check_branch_naming.mjs as a blocking step without skipping or env spoofing", () => {
  assert.ok(fs.existsSync(ciPath), "Missing ci.yml");
  const ciText = fs.readFileSync(ciPath, "utf8");
  const stepBlocks = extractYamlStepBlocks(ciText);
  const checkerSteps = stepBlocks.filter((lines) =>
    lines.some((line) => /\bnode\s+[^\n#]*check_branch_naming\.mjs\b/.test(line)),
  );

  assert.ok(
    checkerSteps.length >= 1,
    "ci.yml must retain an active step that runs node with check_branch_naming.mjs",
  );

  for (const stepLines of checkerSteps) {
    const joined = stepLines.join("\n");
    assert.doesNotMatch(
      joined,
      /^\s*continue-on-error\s*:\s*['"]?(?:true|\$\{\{\s*true\s*\}\})['"]?\s*(?:#.*)?$/im,
      "ci.yml branch naming step must not set continue-on-error: true",
    );
    assert.doesNotMatch(
      joined,
      /^\s*if\s*:\s*['"]?(?:false|\$\{\{\s*false\s*\}\})['"]?\s*(?:#.*)?$/im,
      "ci.yml branch naming step must not be disabled with if: false",
    );
    assert.doesNotMatch(
      joined,
      /\bset\s+\+e\b/,
      "ci.yml branch naming step must not disable errexit with set +e",
    );
    assert.doesNotMatch(
      joined,
      /(?:^|[\s;&|])GITHUB_(?:HEAD_REF|REF_NAME|REF)=/m,
      "ci.yml branch naming step must not override GITHUB_HEAD_REF, GITHUB_REF_NAME, or GITHUB_REF",
    );

    const invokeLines = stepLines.filter((line) => /check_branch_naming\.mjs/.test(line));
    for (const line of invokeLines) {
      const codeOnly = line.replace(/#.*$/, "");
      assert.doesNotMatch(
        codeOnly,
        /\|\|\s*(?:true|:|exit\s+0)\b|;\s*(?:true|exit\s+0)\b/,
        `ci.yml branch naming invocation must remain blocking: ${line.trim()}`,
      );
    }
  }
});

test("DEN-126 locked test and feature remain intact and latest regression manifest records both locked tests as PASS", () => {
  const lockedMatches = collectFiles(
    nodejsTestsDir,
    (f) => path.basename(f) === DEN126_LOCKED_FILENAME,
  );
  assert.equal(
    lockedMatches.length,
    1,
    `Expected exactly one ${DEN126_LOCKED_FILENAME} under the test tree, found ${lockedMatches.length}`,
  );
  const actualLockedSha = sha256File(lockedMatches[0]);
  assert.equal(
    actualLockedSha,
    EXPECTED_DEN126_LOCKED_SHA256,
    `${DEN126_LOCKED_FILENAME} must remain unchanged (expected sha256 ${EXPECTED_DEN126_LOCKED_SHA256}, got ${actualLockedSha})`,
  );

  const featureMatches = collectFiles(
    nodejsTestsDir,
    (f) => path.basename(f) === DEN126_FEATURE_FILENAME,
  );
  assert.ok(
    featureMatches.length >= 1,
    `Missing DEN-126 feature file ${DEN126_FEATURE_FILENAME}`,
  );

  const manifests = fs
    .readdirSync(regressionDir)
    .filter((name) => /^MVP-\d+\.manifest$/.test(name))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  assert.ok(manifests.length >= 2, "Expected MVP regression manifests beyond MVP-2.manifest");

  const latestManifestName = manifests[manifests.length - 1];
  const activeLines = fs
    .readFileSync(path.join(regressionDir, latestManifestName), "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  const passLines = activeLines.filter((l) => /\|\s*PASS\s*$/.test(l));

  assert.ok(
    passLines.some((l) => l.includes(DEN126_LOCKED_FILENAME)),
    `${latestManifestName} must keep ${DEN126_LOCKED_FILENAME} recorded as PASS`,
  );
  assert.ok(
    passLines.some((l) => l.includes(THIS_LOCKED_FILENAME)),
    `${latestManifestName} must record ${THIS_LOCKED_FILENAME} as PASS`,
  );
});
