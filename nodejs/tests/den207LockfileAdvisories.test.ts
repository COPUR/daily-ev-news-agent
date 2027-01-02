import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const nodeDir = path.join(repoRoot, "nodejs");

function semverTuple(raw: string): [number, number, number] {
  const match = String(raw || "").trim().replace(/^[\^~>=<\s]+/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) throw new Error(`Invalid semver: ${raw}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isAtLeast(actual: string, minimum: string): boolean {
  const [a1, a2, a3] = semverTuple(actual);
  const [m1, m2, m3] = semverTuple(minimum);
  if (a1 !== m1) return a1 > m1;
  if (a2 !== m2) return a2 > m2;
  return a3 >= m3;
}

describe("DEN-207 transitive lockfile security advisory overrides", () => {
  it("pins ws, glob, and minimatch overrides in nodejs/package.json to patched releases", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(nodeDir, "package.json"), "utf8")) as {
      overrides?: Record<string, string>;
    };
    expect(pkg.overrides?.ws).toBeDefined();
    expect(pkg.overrides?.glob).toBeDefined();
    expect(pkg.overrides?.minimatch).toBeDefined();
    expect(isAtLeast(pkg.overrides!.ws, "8.23.4")).toBe(true);
    expect(isAtLeast(pkg.overrides!.glob, "15.0.14")).toBe(true);
    expect(isAtLeast(pkg.overrides!.minimatch, "11.0.33")).toBe(true);
  });

  it("resolves every ws, glob, and minimatch entry in nodejs/package-lock.json to patched versions", () => {
    const lock = JSON.parse(fs.readFileSync(path.join(nodeDir, "package-lock.json"), "utf8")) as {
      packages?: Record<string, { version?: string }>;
    };
    const packages = lock.packages || {};
    const minimums: Record<string, string> = {
      ws: "8.23.4",
      glob: "15.0.14",
      minimatch: "11.0.33",
    };

    const seen = new Map<string, string[]>();
    const violations: string[] = [];
    for (const [key, meta] of Object.entries(packages)) {
      const version = String(meta?.version || "").trim();
      if (!version) continue;
      for (const [name, min] of Object.entries(minimums)) {
        if (key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`)) {
          seen.set(name, [...(seen.get(name) || []), version]);
          if (!isAtLeast(version, min)) {
            violations.push(`${key}@${version} < ${min}`);
          }
        }
      }
    }

    expect(seen.get("ws")?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(seen.get("glob")?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(seen.get("minimatch")?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(violations).toEqual([]);
  });

  it("verifies shiftleft parseOsv flags vulnerable ws@8.23.1 HIGH advisories while dependency guardrails pass", async () => {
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

    const depCheck = spawnSync("node", [path.join(repoRoot, "scripts", "check_dependency_guardrails.mjs"), "--silent"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(depCheck.status, depCheck.stderr || depCheck.stdout).toBe(0);
  });
});
