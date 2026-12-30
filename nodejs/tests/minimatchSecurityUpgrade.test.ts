import fs from "node:fs";
import path from "node:path";
import { minimatch } from "minimatch";
import { describe, expect, it } from "vitest";

function parseSemver(v: string): [number, number, number] {
  const m = v.replace(/^\^/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) throw new Error(`Invalid semver: ${v}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

describe("DEN-176 / PR #127 minimatch 11.0.31 security upgrade & lockfile hygiene", () => {
  it("pins minimatch >= 11.0.31 in overrides/lockfile and removes vulnerable cheerio/domutils", () => {
    const pkgPath = path.resolve(process.cwd(), "package.json");
    const lockPath = path.resolve(process.cwd(), "package-lock.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, string>;
      overrides?: Record<string, string>;
    };
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
      packages?: Record<string, { version?: string }>;
    };

    const [ovMaj, ovMin, ovPat] = parseSemver(String(pkg.overrides?.minimatch || ""));
    expect(ovMaj).toBe(11);
    expect(ovMin > 0 || ovPat >= 31).toBe(true);

    const lockedEntries = Object.entries(lock.packages || {}).filter(([k]) =>
      k.endsWith("/minimatch"),
    );
    expect(lockedEntries.length).toBeGreaterThan(0);
    for (const [, meta] of lockedEntries) {
      const [maj, min, pat] = parseSemver(String(meta.version || ""));
      expect(maj).toBe(11);
      expect(min > 0 || pat >= 31).toBe(true);
    }

    expect(pkg.dependencies?.cheerio).toBeUndefined();
    expect(lock.packages?.["node_modules/cheerio"]).toBeUndefined();
    expect(lock.packages?.["node_modules/domutils"]).toBeUndefined();
  });

  it("evaluates minimatch 11.0.31 patterns accurately and without catastrophic backtracking", () => {
    expect(minimatch("nodejs/src/services/connectors/rss.ts", "**/*.ts")).toBe(true);
    expect(minimatch("nodejs/src/services/connectors/rss.ts", "**/*.py")).toBe(false);
    // Regression check for 11.0.29 partial + matchBase folder handling
    expect(minimatch("a/b", "c", { partial: true, matchBase: true })).toBe(true);
    // Adversarial glob pattern must terminate rapidly (nonrecursive glob match)
    const start = Date.now();
    const evilPattern = "a".repeat(25) + "*".repeat(15) + "b";
    expect(minimatch("a".repeat(40), evilPattern)).toBe(false);
    expect(Date.now() - start).toBeLessThan(200);
  });
});
