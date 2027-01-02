import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Given, Then, When } from "@cucumber/cucumber";
import type { DenAcceptanceWorld } from "../support/world.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const HYGIENE_SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "check_repo_hygiene.mjs");

type HygieneFinding = {
  file: string;
  line: number;
  rule: string;
  sample: string;
};

type HygieneModule = {
  scanContent?: (relPath: string, content: string) => HygieneFinding[];
};

type HygieneWorldState = {
  cliExitCode: number | null;
  cliStdout: string;
  cliStderr: string;
  candidates: Array<{ relPath: string; content: string; expectedRule?: string }>;
  scanResults: Array<{ relPath: string; expectedRule?: string; findings: HygieneFinding[] }>;
};

const states = new WeakMap<DenAcceptanceWorld, HygieneWorldState>();

function getState(world: DenAcceptanceWorld): HygieneWorldState {
  let state = states.get(world);
  if (!state) {
    state = {
      cliExitCode: null,
      cliStdout: "",
      cliStderr: "",
      candidates: [],
      scanResults: [],
    };
    states.set(world, state);
  }
  return state;
}

async function loadHygieneScanner(): Promise<(relPath: string, content: string) => HygieneFinding[]> {
  const mod = (await import(pathToFileURL(HYGIENE_SCRIPT_PATH).href)) as HygieneModule;
  assert.equal(typeof mod.scanContent, "function", "scripts/check_repo_hygiene.mjs must export scanContent(relPath, content)");
  return mod.scanContent!;
}

Given("the repository hygiene checker is configured to scan tracked text and Gherkin feature files", function () {
  const source = fs.readFileSync(HYGIENE_SCRIPT_PATH, "utf8");
  assert.ok(source.includes('".feature"'), 'check_repo_hygiene.mjs must include ".feature" in TEXT_EXTENSIONS');
});

When("the repository anonymity and hygiene check runs against the tracked tree", function () {
  const state = getState(this as DenAcceptanceWorld);
  const res = spawnSync("node", [HYGIENE_SCRIPT_PATH], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  state.cliExitCode = res.status;
  state.cliStdout = String(res.stdout || "");
  state.cliStderr = String(res.stderr || "");
});

Then("zero anonymity, external email, absolute home path, or secret findings are reported", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.cliExitCode, 0, state.cliStderr || state.cliStdout);
  assert.ok(state.cliStdout.includes("repo-hygiene: passed"));
});

Then('every locked grader checksum in ".eval.sha256" remains verified', function () {
  const lines = fs
    .readFileSync(path.join(REPO_ROOT, ".eval.sha256"), "utf8")
    .trim()
    .split(/\r?\n/);
  assert.ok(lines.length >= 2);
  for (const line of lines) {
    const match = line.match(/^([a-f0-9]{64})\s+(.+)$/);
    assert.ok(match, `Invalid .eval.sha256 entry: ${line}`);
    const [, expected, relPath] = match;
    const actual = crypto
      .createHash("sha256")
      .update(fs.readFileSync(path.join(REPO_ROOT, relPath)))
      .digest("hex");
    assert.equal(actual, expected, `Checksum mismatch for ${relPath}`);
  }
});

Given(
  "candidate documentation and Gherkin feature content containing a personal-identity literal, a user home path, and a non-example email",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    const leakedGivenName = String.fromCharCode(65, 108, 105);
    const leakedFullName = `${leakedGivenName} ${String.fromCharCode(199, 111, 112, 117, 114)}`;
    const syntheticHomePath = ["", "Users", "sampleuser", "project"].join("/");
    const syntheticExternalEmail = ["person", "corp-domain.invalidmail"].join("@");
    state.candidates = [
      {
        relPath: "docs/sample-policy.md",
        content: `Approved by ${leakedFullName} for release.\n`,
        expectedRule: "anonymity.personal_identity_literal",
      },
      {
        relPath: "nodejs/tests/features/den/sample.feature",
        content: `Feature: Demo\n  Scenario: Home leak\n    Given config at ${syntheticHomePath}\n`,
        expectedRule: "anonymity.absolute_user_home_path",
      },
      {
        relPath: "nodejs/tests/features/den/email.feature",
        content: `Feature: Demo\n  Scenario: Email leak\n    Given contact ${syntheticExternalEmail}\n`,
        expectedRule: "anonymity.external_email_literal",
      },
    ];
  },
);

When("the hygiene content scanner evaluates each candidate artifact", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const scanContent = await loadHygieneScanner();
  state.scanResults = state.candidates.map((candidate) => ({
    relPath: candidate.relPath,
    expectedRule: candidate.expectedRule,
    findings: scanContent(candidate.relPath, candidate.content),
  }));
});

Then("each candidate is rejected with explicit anonymity rule identifiers", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.scanResults.length, 3);
  for (const result of state.scanResults) {
    assert.ok(result.findings.length > 0, `Expected finding for ${result.relPath}`);
    assert.ok(
      result.findings.some((finding) => finding.rule === result.expectedRule),
      `Expected rule ${result.expectedRule} for ${result.relPath}, got ${JSON.stringify(result.findings)}`,
    );
  }
});

Given(
  "candidate documentation and Gherkin feature content using organization slugs, self-hosted runner labels, and Turkish words with benign infixes",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    state.candidates = [
      {
        relPath: "docs/architecture/sample.md",
        content: "Repository COPUR/daily-ev-news-agent uses copur-free runners and approved-by: the owner.\n",
      },
      {
        relPath: "nodejs/tests/features/den/turkish_benign.feature",
        content: "Feature: Turkish copy\n  Scenario: Benign words\n    Given text \"Maliyet analizi kalite ve faaliyet raporu\"\n",
      },
    ];
  },
);

When("the hygiene content scanner evaluates each benign candidate artifact", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const scanContent = await loadHygieneScanner();
  state.scanResults = state.candidates.map((candidate) => ({
    relPath: candidate.relPath,
    findings: scanContent(candidate.relPath, candidate.content),
  }));
});

Then("zero anonymity findings are reported", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.scanResults.length, 2);
  for (const result of state.scanResults) {
    assert.deepEqual(result.findings, [], `Unexpected findings for ${result.relPath}`);
  }
});

Then('the "@DEN-100" owner-authorized live publish step remains bound without personal-name text', function () {
  const feature = fs.readFileSync(
    path.join(REPO_ROOT, "nodejs", "tests", "features", "den", "12_den_100_x_publisher.feature"),
    "utf8",
  );
  const steps = fs.readFileSync(
    path.join(REPO_ROOT, "nodejs", "tests", "acceptance", "steps", "den_x_publisher.steps.ts"),
    "utf8",
  );
  assert.ok(feature.includes("And the owner explicitly authorized live publishing with the mock X v2 transport"));
  assert.ok(steps.includes('"the owner explicitly authorized live publishing with the mock X v2 transport"'));
});
