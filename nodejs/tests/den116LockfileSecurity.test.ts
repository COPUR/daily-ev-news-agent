import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const nodeDir = path.resolve(import.meta.dirname, "..");
const packageJsonPath = path.join(nodeDir, "package.json");
const packageLockPath = path.join(nodeDir, "package-lock.json");

function parseSemver(version: string): [number, number, number] {
  const clean = String(version).trim().replace(/^[^0-9]*/, "").split("-")[0] ?? "0.0.0";
  const [maj = 0, min = 0, pat = 0] = clean.split(".").map((n) => Number.parseInt(n, 10) || 0);
  return [maj, min, pat];
}

function isAtLeast(version: string, min: [number, number, number]): boolean {
  const [a, b, c] = parseSemver(version);
  if (a !== min[0]) return a > min[0];
  if (b !== min[1]) return b > min[1];
  return c >= min[2];
}

describe("DEN-116 lockfile dependency security invariants", () => {
  it("pins css-what >= 8.1.0 and protobufjs >= 7.6.6 in package.json overrides and every package-lock.json entry", () => {
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
      overrides?: Record<string, string>;
    };
    const lock = JSON.parse(fs.readFileSync(packageLockPath, "utf8")) as {
      packages?: Record<string, { version?: string }>;
    };

    expect(pkg.overrides?.["css-what"]).toBe("8.1.0");
    expect(pkg.overrides?.["protobufjs"]).toBe("7.6.6");

    const entries = Object.entries(lock.packages ?? {});
    const cssWhatEntries = entries.filter(([key]) => /(?:^|\/)node_modules\/css-what$/.test(key));
    const protobufjsEntries = entries.filter(([key]) => /(?:^|\/)node_modules\/protobufjs$/.test(key));

    expect(cssWhatEntries.length).toBeGreaterThan(0);
    for (const [pkgPath, meta] of cssWhatEntries) {
      expect(
        isAtLeast(meta.version ?? "", [8, 1, 0]),
        `${pkgPath} locked at ${meta.version}, expected >= 8.1.0`,
      ).toBe(true);
    }

    expect(protobufjsEntries.length).toBeGreaterThan(0);
    for (const [pkgPath, meta] of protobufjsEntries) {
      expect(
        isAtLeast(meta.version ?? "", [7, 6, 6]),
        `${pkgPath} locked at ${meta.version}, expected >= 7.6.6`,
      ).toBe(true);
    }
  });
});
