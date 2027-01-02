import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");

// Unicode-escaped patterns avoid embedding personal-identity literals directly in tests.
const PERSONAL_GIVEN_NAME_RE = new RegExp("\\b\\u0041li\\b", "i");
const PERSONAL_SURNAME_RE = new RegExp("\\u00c7opur|\\b\\u0041li\\s+\\u0043opur\\b", "i");

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

describe("Repository anonymity, hygiene guardrails, and DEN-100 step parity", () => {
  it("scans .feature files in scripts/check_repo_hygiene.mjs and passes cleanly on the repository", () => {
    const hygieneScript = fs.readFileSync(path.join(repoRoot, "scripts", "check_repo_hygiene.mjs"), "utf8");
    expect(hygieneScript).toContain('".feature"');

    const result = spawnSync("node", [path.join(repoRoot, "scripts", "check_repo_hygiene.mjs")], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("repo-hygiene: passed");
  });

  it("removes personal-identity references from docs, workflows, security scripts, and Gherkin feature files", () => {
    const targets = [
      path.join(repoRoot, "deploy", "CLOUD-PROPOSAL-den.md"),
      ...walkFiles(path.join(repoRoot, "docs")),
      ...walkFiles(path.join(repoRoot, ".github", "workflows")),
      ...walkFiles(path.join(repoRoot, "scripts", "security")),
      ...walkFiles(path.join(repoRoot, "nodejs", "tests", "features")),
    ].filter((filePath) => /\.(?:md|ya?ml|sh|mjs|js|feature)$/i.test(filePath));

    const leaks: string[] = [];
    for (const filePath of targets) {
      const rel = path.relative(repoRoot, filePath);
      const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
      lines.forEach((line, index) => {
        if (PERSONAL_GIVEN_NAME_RE.test(line) || PERSONAL_SURNAME_RE.test(line)) {
          leaks.push(`${rel}:${index + 1}`);
        }
      });
    }
    expect(leaks).toEqual([]);
  });

  it("keeps @DEN-100 Gherkin steps synchronized with den_x_publisher.steps.ts without personal-name step bindings", () => {
    const feature = fs.readFileSync(
      path.join(repoRoot, "nodejs", "tests", "features", "den", "12_den_100_x_publisher.feature"),
      "utf8",
    );
    const steps = fs.readFileSync(
      path.join(repoRoot, "nodejs", "tests", "acceptance", "steps", "den_x_publisher.steps.ts"),
      "utf8",
    );

    expect(feature).toContain("And the owner explicitly authorized live publishing with the mock X v2 transport");
    expect(steps).toContain('"the owner explicitly authorized live publishing with the mock X v2 transport"');
    expect(PERSONAL_GIVEN_NAME_RE.test(steps)).toBe(false);
  });

  it("preserves locked grader checksums in .eval.sha256", () => {
    const manifest = fs.readFileSync(path.join(repoRoot, ".eval.sha256"), "utf8").trim().split(/\r?\n/);
    expect(manifest.length).toBeGreaterThanOrEqual(2);
    for (const entry of manifest) {
      const match = entry.match(/^([a-f0-9]{64})\s+(.+)$/);
      expect(match, `Invalid .eval.sha256 line: ${entry}`).not.toBeNull();
      const [, expectedHash, relPath] = match!;
      const actualHash = crypto
        .createHash("sha256")
        .update(fs.readFileSync(path.join(repoRoot, relPath)))
        .digest("hex");
      expect(actualHash, `Checksum drift in ${relPath}`).toBe(expectedHash);
    }
  });

  it("pins patched ws and glob overrides in nodejs/package.json to clear high-severity lockfile advisories", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "nodejs", "package.json"), "utf8")) as {
      overrides?: Record<string, string>;
    };
    expect(pkg.overrides?.ws).toMatch(/^\^?8\.23\.[4-9]|^\^?8\.(?:2[4-9]|[3-9]\d)|^\^?9\./);
    expect(pkg.overrides?.glob).toMatch(/^\^?15\.0\.(?:2[1-9]|[3-9]\d)|^\^?15\.[1-9]/);
  });

  it("exports scanContent in scripts/check_repo_hygiene.mjs to catch personal-identity, home-path, and email leaks without false positives", async () => {
    const hygieneUrl = pathToFileURL(path.join(repoRoot, "scripts", "check_repo_hygiene.mjs")).href;
    const mod = (await import(hygieneUrl)) as {
      scanContent?: (relPath: string, content: string) => Array<{ rule: string; file: string; line: number }>;
    };
    expect(typeof mod.scanContent).toBe("function");

    const givenName = String.fromCharCode(65, 108, 105);
    const surname = String.fromCharCode(199, 111, 112, 117, 114);
    expect(mod.scanContent!("docs/test-doc.md", `Approved by ${givenName} ${surname}\n`).map((f) => f.rule)).toContain(
      "anonymity.personal_identity_literal",
    );
    expect(
      mod.scanContent!("nodejs/tests/features/den/sample.feature", `Given ${givenName} authorizes publish\n`).map((f) => f.rule),
    ).toContain("anonymity.personal_identity_literal");
    const syntheticHomePath = ["", "Users", "devuser", "work"].join("/");
    const syntheticExternalEmail = ["user", "corp-mail.invalid"].join("@");
    expect(
      mod.scanContent!("nodejs/tests/features/den/sample.feature", `Given path ${syntheticHomePath}\n`).map((f) => f.rule),
    ).toContain("anonymity.absolute_user_home_path");
    expect(
      mod.scanContent!("nodejs/tests/features/den/sample.feature", `Given mail ${syntheticExternalEmail}\n`).map((f) => f.rule),
    ).toContain("anonymity.external_email_literal");

    // Benign organization slugs, runner labels, and Turkish word infixes must not trigger false positives
    expect(
      mod.scanContent!(
        "docs/sample.md",
        "COPUR/daily-ev-news-agent runs on copur-free; Maliyet analizi kalite ve faaliyet raporu.\n",
      ),
    ).toEqual([]);
  });

  it("replaces personal-name test actor fixtures across non-guardrail unit tests and acceptance steps", () => {
    const cleanedTestFiles = [
      "nodejs/tests/acceptance/steps/den_118_transactional_shorts_outbox.steps.ts",
      "nodejs/tests/acceptance/steps/den_22_restricted_implementation_consumer.steps.ts",
      "nodejs/tests/acceptance/steps/den_59_ai_video_shorts_publishers.steps.ts",
      "nodejs/tests/acceptance/steps/den_61_self_optimisation_loop.steps.ts",
      "nodejs/tests/acceptance/steps/den_70_cherry_pick_x_thread.steps.ts",
      "nodejs/tests/acceptance/steps/den_72_autonomous_comment_replies.steps.ts",
      "nodejs/tests/acceptance/steps/den_80_seven_stage_dry_run_journey.steps.ts",
      "nodejs/tests/den100XPublisher.test.ts",
      "nodejs/tests/den118TransactionalShortsOutbox.test.ts",
      "nodejs/tests/den119ShortsRenditionBridge.test.ts",
      "nodejs/tests/den22RestrictedImplementationConsumer.test.ts",
      "nodejs/tests/den59AiVideoShortsPublishers.test.ts",
      "nodejs/tests/den61SelfOptimisationLoop.test.ts",
      "nodejs/tests/den70CherryPickXThread.test.ts",
      "nodejs/tests/den72AutonomousCommentReplies.test.ts",
      "nodejs/tests/den80SevenStageDryRunJourney.test.ts",
      "nodejs/tests/localAuthAndTwelveFactor.test.ts",
      "nodejs/tests/routesComprehensiveCoverage.test.ts",
      "nodejs/tests/simpleWebAuthnAdapter.test.ts",
      "nodejs/tests/sourcesAuthBola.test.ts",
      "nodejs/tests/xDryRunPublisher.test.ts",
    ];
    const leaks: string[] = [];
    for (const relPath of cleanedTestFiles) {
      const lines = fs.readFileSync(path.join(repoRoot, relPath), "utf8").split(/\r?\n/);
      lines.forEach((line, index) => {
        if (PERSONAL_GIVEN_NAME_RE.test(line) || PERSONAL_SURNAME_RE.test(line)) {
          leaks.push(`${relPath}:${index + 1}`);
        }
      });
    }
    expect(leaks).toEqual([]);
  });
});
