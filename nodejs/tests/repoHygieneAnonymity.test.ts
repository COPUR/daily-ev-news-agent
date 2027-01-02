import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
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
});
