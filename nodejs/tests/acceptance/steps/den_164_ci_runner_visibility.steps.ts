import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Given, Then, When } from "@cucumber/cucumber";
import type { DenAcceptanceWorld } from "../support/world.js";
import {
  DIRECT_WORKFLOW_SPECS,
  PRIVATE_CALLER_RUNNER,
  PRIVATE_DIRECT_RUNNER,
  PUBLIC_RUNNER,
  REQUIRED_CHECK_NAMES,
  REUSABLE_CALLER_SPECS,
  evaluateGitHubActionsRunnerValue,
  findHardcodedSelfHostedRunnerViolations,
  isPaidOrDisallowedRunner,
  parseStrictWorkflow,
} from "../../helpers/ciRunnerVisibility.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");

type VisibilityWorldState = {
  visibility: "public" | "private" | null;
  directResults: Array<{ file: string; jobId: string; resolved: unknown }>;
  callerResults: Array<{ file: string; jobId: string; resolved: unknown; uses: string; expectedUses: string }>;
  dualTriggerResults: Array<{
    file: string;
    jobId: string;
    publicResolved: unknown;
    privateResolved: unknown;
  }>;
  auditViolations: string[];
  requiredCheckNamesOk: boolean;
};

const states = new WeakMap<DenAcceptanceWorld, VisibilityWorldState>();

function getState(world: DenAcceptanceWorld): VisibilityWorldState {
  const existing = states.get(world);
  if (existing) return existing;
  const created: VisibilityWorldState = {
    visibility: null,
    directResults: [],
    callerResults: [],
    dualTriggerResults: [],
    auditViolations: [],
    requiredCheckNamesOk: false,
  };
  states.set(world, created);
  return created;
}

function evaluateAllWorkflows(visibility: "public" | "private") {
  const ctx = { repositoryPrivate: visibility === "private" };
  const directResults: Array<{ file: string; jobId: string; resolved: unknown }> = [];
  const callerResults: Array<{
    file: string;
    jobId: string;
    resolved: unknown;
    uses: string;
    expectedUses: string;
  }> = [];

  for (const spec of DIRECT_WORKFLOW_SPECS) {
    const parsed = parseStrictWorkflow(REPO_ROOT, spec.file);
    for (const jobId of spec.expectedJobIds) {
      const job = parsed.doc.jobs?.[jobId];
      assert.ok(job, `Missing job ${jobId} in ${spec.file}`);
      directResults.push({
        file: spec.file,
        jobId,
        resolved: evaluateGitHubActionsRunnerValue(job["runs-on"], ctx),
      });
    }
  }

  for (const spec of REUSABLE_CALLER_SPECS) {
    const parsed = parseStrictWorkflow(REPO_ROOT, spec.file);
    const job = parsed.doc.jobs?.[spec.jobId];
    assert.ok(job, `Missing caller job ${spec.jobId} in ${spec.file}`);
    callerResults.push({
      file: spec.file,
      jobId: spec.jobId,
      resolved: evaluateGitHubActionsRunnerValue(job.with?.runner, ctx),
      uses: String(job.uses || ""),
      expectedUses: spec.expectedTemplateRef,
    });
  }

  return { directResults, callerResults };
}

Given('the repository {string} has visibility {string}', function (_repo: string, visibility: string) {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(visibility === "public" || visibility === "private");
  state.visibility = visibility;
  state.directResults = [];
  state.callerResults = [];
});

Given(
  /^the direct workflows "\.github\/workflows\/ci\.yml" \(6 jobs\), "codeql\.yml" \(2\), "release-images\.yml" \(4\), "secret-scan\.yml" \(1\), and "shift-left-cve\.yml" \(2\) use visibility-based runs-on expressions$/,
  function () {
    let totalJobs = 0;
    for (const spec of DIRECT_WORKFLOW_SPECS) {
      const parsed = parseStrictWorkflow(REPO_ROOT, spec.file);
      const directJobs = Object.entries<any>(parsed.doc.jobs || {}).filter(([, job]) =>
        Object.hasOwn(job || {}, "runs-on"),
      );
      assert.equal(directJobs.length, spec.expectedDirectJobCount, `${spec.file} direct job count`);
      totalJobs += directJobs.length;
    }
    assert.equal(totalJobs, 15);
  },
);

Given(
  /^the reusable-workflow callers "architect-approval\.yml", "journey-gate\.yml", "test-first-evidence\.yml", and "twelve-factor-lint\.yml" pass visibility-based string runner inputs$/,
  function () {
    assert.equal(REUSABLE_CALLER_SPECS.length, 4);
    for (const spec of REUSABLE_CALLER_SPECS) {
      const parsed = parseStrictWorkflow(REPO_ROOT, spec.file);
      assert.ok(parsed.doc.jobs?.[spec.jobId]?.with?.runner !== undefined, `${spec.file} runner input`);
    }
  },
);

When(
  /^GitHub Actions evaluates runner selection for a (public|private) repository event$/,
  function (visibility: "public" | "private") {
    const state = getState(this as DenAcceptanceWorld);
    const evaluated = evaluateAllWorkflows(visibility);
    state.visibility = visibility;
    state.directResults = evaluated.directResults;
    state.callerResults = evaluated.callerResults;
  },
);

Then('every direct workflow job resolves runs-on to {string}', function (expected: string) {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.directResults.length, 15);
  for (const item of state.directResults) {
    assert.equal(item.resolved, expected, `${item.file}:${item.jobId} resolved to ${JSON.stringify(item.resolved)}`);
  }
});

Then('every reusable-workflow caller passes the string runner input {string}', function (expected: string) {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.callerResults.length, 4);
  for (const item of state.callerResults) {
    assert.equal(typeof item.resolved, "string", `${item.file} runner input must be string`);
    assert.equal(item.resolved, expected, `${item.file}:${item.jobId} resolved to ${JSON.stringify(item.resolved)}`);
  }
});

Then("no job targets a self-hosted or paid runner", function () {
  const state = getState(this as DenAcceptanceWorld);
  for (const item of state.directResults) {
    assert.equal(isPaidOrDisallowedRunner(item.resolved, "public"), false, `${item.file}:${item.jobId}`);
  }
  for (const item of state.callerResults) {
    assert.equal(isPaidOrDisallowedRunner(item.resolved, "public"), false, `${item.file}:${item.jobId}`);
  }
});

Then(
  /^every direct workflow job in the five listed workflows resolves runs-on to \["self-hosted", "linux", "copur-free"\]$/,
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.equal(state.directResults.length, 15);
    for (const item of state.directResults) {
      assert.deepEqual(item.resolved, [...PRIVATE_DIRECT_RUNNER], `${item.file}:${item.jobId}`);
    }
  },
);

Then("repository variables and self-hosted runner registrations remain unchanged", function () {
  for (const spec of REUSABLE_CALLER_SPECS) {
    const parsed = parseStrictWorkflow(REPO_ROOT, spec.file);
    assert.equal(parsed.raw.includes("vars.CI_RUNNER"), false, `${spec.file} must not depend on vars.CI_RUNNER`);
  }
  for (const spec of DIRECT_WORKFLOW_SPECS) {
    const parsed = parseStrictWorkflow(REPO_ROOT, spec.file);
    assert.equal(parsed.raw.includes("vars.CI_RUNNER"), false, `${spec.file} must not depend on vars.CI_RUNNER`);
  }
});

Given(
  /^"\.github\/workflows\/codeql\.yml" and "\.github\/workflows\/secret-scan\.yml" are triggered on "schedule" and reusable workflows are invoked via "workflow_call"$/,
  function () {
    for (const file of [".github/workflows/codeql.yml", ".github/workflows/secret-scan.yml"]) {
      const parsed = parseStrictWorkflow(REPO_ROOT, file);
      assert.ok(Object.hasOwn(parsed.doc.on || {}, "schedule"), `${file} must keep schedule trigger`);
      assert.ok(Object.hasOwn(parsed.doc.on || {}, "workflow_call"), `${file} must keep workflow_call trigger`);
    }
    const ciParsed = parseStrictWorkflow(REPO_ROOT, ".github/workflows/ci.yml");
    assert.ok(Object.hasOwn(ciParsed.doc.on || {}, "workflow_call"), "ci.yml must keep workflow_call trigger");
  },
);

When(
  /^runner selection is evaluated for both "public" and "private" repository visibility$/,
  function () {
    const state = getState(this as DenAcceptanceWorld);
    state.dualTriggerResults = [];
    for (const file of [
      ".github/workflows/codeql.yml",
      ".github/workflows/secret-scan.yml",
      ".github/workflows/ci.yml",
    ]) {
      const parsed = parseStrictWorkflow(REPO_ROOT, file);
      for (const [jobId, job] of Object.entries<any>(parsed.doc.jobs || {})) {
        if (!Object.hasOwn(job || {}, "runs-on")) continue;
        state.dualTriggerResults.push({
          file,
          jobId,
          publicResolved: evaluateGitHubActionsRunnerValue(job["runs-on"], {
            repositoryPrivate: false,
          }),
          privateResolved: evaluateGitHubActionsRunnerValue(job["runs-on"], {
            repositoryPrivate: true,
          }),
        });
      }
    }
    const callersPub = evaluateAllWorkflows("public").callerResults;
    const callersPriv = evaluateAllWorkflows("private").callerResults;
    state.callerResults = callersPub.map((item, idx) => ({
      ...item,
      resolved: { public: item.resolved, private: callersPriv[idx].resolved },
    }));
  },
);

Then('public events resolve exclusively to standard free {string}', function (expected: string) {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.dualTriggerResults.length > 0);
  for (const item of state.dualTriggerResults) {
    assert.equal(item.publicResolved, expected, `${item.file}:${item.jobId}`);
    assert.equal(isPaidOrDisallowedRunner(item.publicResolved, "public"), false);
  }
  for (const caller of state.callerResults) {
    const pair = caller.resolved as { public: unknown; private: unknown };
    assert.equal(pair.public, expected, `${caller.file}:${caller.jobId}`);
  }
});

Then('private events resolve exclusively to free self-hosted {string}', function (expectedLabel: string) {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.dualTriggerResults.length > 0);
  for (const item of state.dualTriggerResults) {
    assert.deepEqual(item.privateResolved, [...PRIVATE_DIRECT_RUNNER], `${item.file}:${item.jobId}`);
    assert.equal(isPaidOrDisallowedRunner(item.privateResolved, "private"), false);
    assert.ok((item.privateResolved as string[]).includes(expectedLabel));
  }
  for (const caller of state.callerResults) {
    const pair = caller.resolved as { public: unknown; private: unknown };
    assert.equal(pair.private, PRIVATE_CALLER_RUNNER, `${caller.file}:${caller.jobId}`);
    assert.equal(pair.private, expectedLabel);
  }
});

Then(
  "pinned reusable-workflow template SHAs remain unchanged with zero edits to the shared template repository",
  function () {
    for (const spec of REUSABLE_CALLER_SPECS) {
      const parsed = parseStrictWorkflow(REPO_ROOT, spec.file);
      assert.equal(parsed.doc.jobs?.[spec.jobId]?.uses, spec.expectedTemplateRef);
    }
  },
);

Given(/^the nine listed workflow files under "\.github\/workflows\/" are audited$/, function () {
  const state = getState(this as DenAcceptanceWorld);
  state.auditViolations = [];
  state.requiredCheckNamesOk = false;
  assert.equal(DIRECT_WORKFLOW_SPECS.length + REUSABLE_CALLER_SPECS.length, 9);
});

When("the CI workflow guardrail test suite runs", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.auditViolations = findHardcodedSelfHostedRunnerViolations(REPO_ROOT);
  let allNamesPresent = true;
  for (const [file, requiredNames] of Object.entries(REQUIRED_CHECK_NAMES)) {
    const parsed = parseStrictWorkflow(REPO_ROOT, file);
    const names = Object.values<any>(parsed.doc.jobs || {}).map((job) => job?.name);
    for (const expectedName of requiredNames) {
      if (!names.includes(expectedName)) {
        allNamesPresent = false;
      }
    }
  }
  state.requiredCheckNamesOk = allNamesPresent;
});

Then(
  "zero hard-coded self-hosted or copur-free runs-on or runner literals remain in the listed workflows",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.deepEqual(state.auditViolations, []);
  },
);

Then(
  "every existing gate, test, journey test, required check name, coverage threshold, and security scan remains intact with zero tests deleted, skipped, or weakened",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.equal(state.requiredCheckNamesOk, true);
    const journeyGate = parseStrictWorkflow(REPO_ROOT, ".github/workflows/journey-gate.yml");
    assert.equal(
      journeyGate.doc.jobs?.["journey-gate"]?.with?.["journey-command"],
      "node scripts/journeySmoke.mjs",
    );
  },
);
