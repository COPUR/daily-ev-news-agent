import path from "node:path";
import { describe, expect, it } from "vitest";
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
} from "./helpers/ciRunnerVisibility.js";

const REPO_ROOT = path.resolve(process.cwd(), "..");

describe("DEN-164: visibility-based free CI runner selection", () => {
  it("routes all 15 direct workflow jobs to free ubuntu-latest when repository is public", () => {
    let totalDirectJobs = 0;

    for (const spec of DIRECT_WORKFLOW_SPECS) {
      const parsed = parseStrictWorkflow(REPO_ROOT, spec.file);
      const directJobs = Object.entries<any>(parsed.doc.jobs || {}).filter(([, job]) =>
        Object.hasOwn(job || {}, "runs-on"),
      );

      expect(directJobs.map(([id]) => id)).toEqual([...spec.expectedJobIds]);
      expect(directJobs).toHaveLength(spec.expectedDirectJobCount);
      totalDirectJobs += directJobs.length;

      for (const [jobId, job] of directJobs) {
        const resolvedPublic = evaluateGitHubActionsRunnerValue(job["runs-on"], {
          repositoryPrivate: false,
        });
        expect(resolvedPublic, `${spec.file}:${jobId} (public)`).toBe(PUBLIC_RUNNER);
        expect(
          isPaidOrDisallowedRunner(resolvedPublic, "public"),
          `${spec.file}:${jobId} must not target self-hosted or paid runner on public`,
        ).toBe(false);

        // Fail-safe isolation: missing repository metadata never exposes self-hosted runners
        const resolvedMissing = evaluateGitHubActionsRunnerValue(job["runs-on"], {});
        expect(resolvedMissing, `${spec.file}:${jobId} (missing repo metadata fail-safe)`).toBe(
          PUBLIC_RUNNER,
        );
      }
    }

    expect(totalDirectJobs).toBe(15);
  });

  it("restores free self-hosted [self-hosted, linux, copur-free] on all 15 direct jobs when repository is private", () => {
    for (const spec of DIRECT_WORKFLOW_SPECS) {
      const parsed = parseStrictWorkflow(REPO_ROOT, spec.file);
      for (const jobId of spec.expectedJobIds) {
        const job = parsed.doc.jobs[jobId];
        const resolvedPrivate = evaluateGitHubActionsRunnerValue(job["runs-on"], {
          repositoryPrivate: true,
        });
        expect(resolvedPrivate, `${spec.file}:${jobId} (private)`).toEqual([
          ...PRIVATE_DIRECT_RUNNER,
        ]);
        expect(
          isPaidOrDisallowedRunner(resolvedPrivate, "private"),
          `${spec.file}:${jobId} must select free self-hosted copur-free on private`,
        ).toBe(false);
      }
    }
  });

  it("passes string runner ubuntu-latest (public) and copur-free (private) across all 4 reusable callers with pinned SHAs intact", () => {
    for (const spec of REUSABLE_CALLER_SPECS) {
      const parsed = parseStrictWorkflow(REPO_ROOT, spec.file);
      const job = parsed.doc.jobs?.[spec.jobId];
      expect(job, `${spec.file} missing job ${spec.jobId}`).toBeDefined();
      expect(job.uses, `${spec.file} must keep pinned template SHA unchanged`).toBe(
        spec.expectedTemplateRef,
      );

      const runnerExpr = job.with?.runner;
      expect(typeof runnerExpr).toBe("string");

      const publicRunner = evaluateGitHubActionsRunnerValue(runnerExpr, {
        repositoryPrivate: false,
      });
      const privateRunner = evaluateGitHubActionsRunnerValue(runnerExpr, {
        repositoryPrivate: true,
      });

      expect(publicRunner, `${spec.file} public runner input`).toBe(PUBLIC_RUNNER);
      expect(typeof publicRunner).toBe("string");
      expect(privateRunner, `${spec.file} private runner input`).toBe(PRIVATE_CALLER_RUNNER);
      expect(typeof privateRunner).toBe("string");
      expect(isPaidOrDisallowedRunner(publicRunner, "public")).toBe(false);
      expect(isPaidOrDisallowedRunner(privateRunner, "private")).toBe(false);
    }
  });

  it("ensures scheduled (codeql.yml, secret-scan.yml) and reusable (workflow_call) triggers never select paid runners", () => {
    for (const scheduledFile of [
      ".github/workflows/codeql.yml",
      ".github/workflows/secret-scan.yml",
    ]) {
      const parsed = parseStrictWorkflow(REPO_ROOT, scheduledFile);
      expect(Object.hasOwn(parsed.doc.on || {}, "schedule"), `${scheduledFile} schedule trigger`).toBe(true);
      expect(
        Object.hasOwn(parsed.doc.on || {}, "workflow_call"),
        `${scheduledFile} workflow_call trigger`,
      ).toBe(true);

      for (const [jobId, job] of Object.entries<any>(parsed.doc.jobs || {})) {
        const publicRunner = evaluateGitHubActionsRunnerValue(job["runs-on"], {
          repositoryPrivate: false,
        });
        const privateRunner = evaluateGitHubActionsRunnerValue(job["runs-on"], {
          repositoryPrivate: true,
        });
        expect(publicRunner, `${scheduledFile}:${jobId} public`).toBe(PUBLIC_RUNNER);
        expect(privateRunner, `${scheduledFile}:${jobId} private`).toEqual([
          ...PRIVATE_DIRECT_RUNNER,
        ]);
        expect(isPaidOrDisallowedRunner(publicRunner, "public")).toBe(false);
        expect(isPaidOrDisallowedRunner(privateRunner, "private")).toBe(false);
      }
    }

    const ciWorkflow = parseStrictWorkflow(REPO_ROOT, ".github/workflows/ci.yml");
    expect(Object.hasOwn(ciWorkflow.doc.on || {}, "workflow_call")).toBe(true);
  });

  it("leaves zero hard-coded self-hosted or copur-free runner literals and preserves all required check names", () => {
    expect(findHardcodedSelfHostedRunnerViolations(REPO_ROOT)).toEqual([]);

    for (const [file, requiredNames] of Object.entries(REQUIRED_CHECK_NAMES)) {
      const parsed = parseStrictWorkflow(REPO_ROOT, file);
      const jobNames = Object.values<any>(parsed.doc.jobs || {}).map((job) => job?.name);
      for (const expectedName of requiredNames) {
        expect(jobNames, `${file} must preserve required check "${expectedName}"`).toContain(
          expectedName,
        );
      }
    }
  });

  it("ensures ci.yml installs Playwright Chromium before Cumulative BDD regression for ephemeral ubuntu-latest runners", () => {
    const parsed = parseStrictWorkflow(REPO_ROOT, ".github/workflows/ci.yml");
    const steps: Array<{ name?: string; run?: string }> = parsed.doc.jobs?.quality?.steps || [];
    const installIdx = steps.findIndex(
      (step) => typeof step.run === "string" && step.run.includes("playwright install") && step.run.includes("chromium"),
    );
    const bddIdx = steps.findIndex((step) => step.name === "Cumulative BDD regression (@mvp or @mvp2)");

    expect(bddIdx, "Cumulative BDD regression step must exist in ci.yml quality job").toBeGreaterThan(-1);
    expect(installIdx, "Playwright Chromium install step must exist before Cumulative BDD regression").toBeGreaterThan(-1);
    expect(installIdx).toBeLessThan(bddIdx);
  });
});
