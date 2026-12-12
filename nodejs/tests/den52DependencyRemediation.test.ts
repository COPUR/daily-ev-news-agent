import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..", "..");

function parseSemver(version: string): [number, number, number] {
  const clean = version.trim().replace(/^v/, "").split("-")[0];
  const parts = clean.split(".").map((n) => Number.parseInt(n, 10));
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function collectLockVersions(lockPath: string, targetPkg: string): string[] {
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
    packages?: Record<string, { version?: string }>;
  };
  const found: string[] = [];
  for (const [pkgPath, meta] of Object.entries(lock.packages ?? {})) {
    if (
      (pkgPath === `node_modules/${targetPkg}` || pkgPath.endsWith(`/node_modules/${targetPkg}`))
      && typeof meta.version === "string"
    ) {
      found.push(meta.version);
    }
  }
  return found;
}

describe("DEN-52 medium Dependabot alert remediation & supply-chain hygiene", () => {
  it("resolves patched non-vulnerable vitest & @vitest/mocker (>= 4.1.12) across nodejs and ui lockfiles", () => {
    for (const rel of ["nodejs/package-lock.json", "ui/package-lock.json"]) {
      const lockPath = path.join(ROOT, rel);
      for (const pkg of ["vitest", "@vitest/mocker"]) {
        const versions = collectLockVersions(lockPath, pkg);
        expect(versions.length, `${rel} must lock ${pkg}`).toBeGreaterThan(0);
        for (const v of versions) {
          expect(
            compareSemver(v, "4.1.12"),
            `${rel} resolved ${pkg}@${v} which must be >= 4.1.12`,
          ).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });

  it("resolves patched @opentelemetry/instrumentation-http (>= 0.222.0) in nodejs/package-lock.json", () => {
    const lockPath = path.join(ROOT, "nodejs/package-lock.json");
    const versions = collectLockVersions(lockPath, "@opentelemetry/instrumentation-http");
    expect(versions.length).toBeGreaterThan(0);
    for (const v of versions) {
      expect(
        compareSemver(v, "0.222.0"),
        `nodejs @opentelemetry/instrumentation-http@${v} must be >= 0.222.0`,
      ).toBeGreaterThanOrEqual(0);
    }
  });

  it("resolves patched glob (>= 14.0.6) and minimatch (>= 11.0.8) in nodejs/package-lock.json", () => {
    const lockPath = path.join(ROOT, "nodejs/package-lock.json");
    for (const [pkg, minVer] of [
      ["glob", "14.0.6"],
      ["minimatch", "11.0.8"],
    ] as const) {
      const versions = collectLockVersions(lockPath, pkg);
      for (const v of versions) {
        expect(
          compareSemver(v, minVer),
          `nodejs ${pkg}@${v} must be >= ${minVer}`,
        ).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
