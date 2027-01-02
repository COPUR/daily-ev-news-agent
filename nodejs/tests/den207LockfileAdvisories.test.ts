import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const nodeDir = path.join(repoRoot, "nodejs");

type LockfileMinimumReport = {
  errors: string[];
  checked: Record<string, { override: string | null; minimum: string; resolvedVersions: string[] }>;
};

async function loadDependencyGuardrails() {
  const url = pathToFileURL(path.join(repoRoot, "scripts", "check_dependency_guardrails.mjs")).href;
  return (await import(url)) as {
    evaluateLockfileMinimumVersions?: (
      overrides: Record<string, string>,
      lockPackages: Record<string, { version?: string }>,
      minimumVersions: Record<string, string>,
    ) => LockfileMinimumReport;
  };
}

describe("DEN-207 / DEN-208 transitive lockfile security advisory overrides", () => {
  it("enforces minimumOverrideVersions for ws, glob, and minimatch via scripts/check_dependency_guardrails.mjs", async () => {
    const guardrailsCfg = JSON.parse(
      fs.readFileSync(path.join(nodeDir, "config", "dependency-guardrails.json"), "utf8"),
    ) as { minimumOverrideVersions?: Record<string, string> };

    expect(guardrailsCfg.minimumOverrideVersions).toEqual(
      expect.objectContaining({
        ws: "8.23.4",
        glob: "15.0.14",
        minimatch: "11.0.33",
      }),
    );

    const mod = await loadDependencyGuardrails();
    expect(typeof mod.evaluateLockfileMinimumVersions).toBe("function");

    const pkg = JSON.parse(fs.readFileSync(path.join(nodeDir, "package.json"), "utf8")) as {
      overrides?: Record<string, string>;
    };
    const lock = JSON.parse(fs.readFileSync(path.join(nodeDir, "package-lock.json"), "utf8")) as {
      packages?: Record<string, { version?: string }>;
    };

    const report = mod.evaluateLockfileMinimumVersions!(
      pkg.overrides || {},
      lock.packages || {},
      guardrailsCfg.minimumOverrideVersions!,
    );
    expect(report.errors).toEqual([]);
    expect(report.checked.ws?.resolvedVersions.length).toBeGreaterThanOrEqual(1);
    expect(report.checked.glob?.resolvedVersions.length).toBeGreaterThanOrEqual(1);
    expect(report.checked.minimatch?.resolvedVersions.length).toBeGreaterThanOrEqual(1);
  });

  it("fails closed on vulnerable nested lockfile entries, missing overrides, and empty lockfiles", async () => {
    const mod = await loadDependencyGuardrails();
    expect(typeof mod.evaluateLockfileMinimumVersions).toBe("function");

    const floors = { ws: "8.23.4", glob: "15.0.14", minimatch: "11.0.33" };

    // Nested vulnerable copy must be rejected even if top-level is patched
    const nestedReport = mod.evaluateLockfileMinimumVersions!(
      { ws: "8.23.4", glob: "^15.0.21", minimatch: "^11.0.33" },
      {
        "node_modules/ws": { version: "8.23.4" },
        "node_modules/example/node_modules/ws": { version: "8.23.1" },
        "node_modules/glob": { version: "15.0.21" },
        "node_modules/minimatch": { version: "11.0.33" },
      },
      floors,
    );
    expect(nestedReport.errors.some((err) => err.includes("example/node_modules/ws") && err.includes("8.23.1"))).toBe(true);

    // Empty lockfile & missing overrides must fail closed (never vacuously pass)
    const emptyReport = mod.evaluateLockfileMinimumVersions!({}, {}, floors);
    expect(emptyReport.errors.length).toBeGreaterThanOrEqual(6);
  });

  it("verifies shiftleft parseOsv flags vulnerable ws@8.23.1, baseline has zero stale osv:npm debt, and dependency guardrails pass", async () => {
    const shiftleftUrl = pathToFileURL(path.join(repoRoot, "scripts", "security", "shiftleft.mjs")).href;
    const shiftleft = (await import(shiftleftUrl)) as {
      parseOsv: (rawJson: string) => Array<{ key: string; severity: string }>;
    };

    const parsed = shiftleft.parseOsv(JSON.stringify({
      results: [
        {
          source: { path: "nodejs/package-lock.json" },
          packages: [
            {
              package: { ecosystem: "npm", name: "ws", version: "8.23.1" },
              groups: [{ ids: ["GHSA-rx28-c24h-x234"], max_severity: "7.5" }],
              vulnerabilities: [
                {
                  id: "GHSA-rx28-c24h-x234",
                  database_specific: { severity: "HIGH" },
                },
              ],
            },
          ],
        },
      ],
    }));
    expect(parsed).toEqual([
      expect.objectContaining({
        key: expect.stringContaining("GHSA-rx28-c24h-x234"),
        severity: "HIGH",
      }),
    ]);

    const baseline = JSON.parse(
      fs.readFileSync(path.join(repoRoot, ".security", "cve-baseline.json"), "utf8"),
    ) as { counts?: Record<string, number>; entries?: Array<{ key: string; severity: string }> };
    const staleNpmBaselineEntries = (baseline.entries || []).filter((entry) => entry.key.startsWith("osv:npm/"));
    expect(staleNpmBaselineEntries).toEqual([]);
    expect(baseline.counts?.MEDIUM ?? 0).toBe(0);

    const depCheck = spawnSync("node", [path.join(repoRoot, "scripts", "check_dependency_guardrails.mjs"), "--silent"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(depCheck.status, depCheck.stderr || depCheck.stdout).toBe(0);
  });
});
