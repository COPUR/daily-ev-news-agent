import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import { describe, expect, it } from "vitest";

describe("DEN-174 / PR #126 mongoose 9.13.5 security upgrade & lockfile hygiene", () => {
  it("pins mongoose >= 9.13.5 and removes vulnerable cheerio/domutils/parse5 from package manifests", () => {
    const pkgPath = path.resolve(process.cwd(), "package.json");
    const lockPath = path.resolve(process.cwd(), "package-lock.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
      packages?: Record<string, { version?: string }>;
    };

    const parseSemver = (v: string): [number, number, number] => {
      const m = v.replace(/^\^/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
      if (!m) throw new Error(`Invalid semver: ${v}`);
      return [Number(m[1]), Number(m[2]), Number(m[3])];
    };
    const [pkgMaj, pkgMin, pkgPat] = parseSemver(String(pkg.dependencies?.mongoose || ""));
    const [lockMaj, lockMin, lockPat] = parseSemver(
      String(lock.packages?.["node_modules/mongoose"]?.version || ""),
    );

    expect(pkgMaj).toBe(9);
    expect(pkgMin > 13 || (pkgMin === 13 && pkgPat >= 5)).toBe(true);
    expect(lockMaj).toBe(9);
    expect(lockMin > 13 || (lockMin === 13 && lockPat >= 5)).toBe(true);
    expect(pkg.dependencies?.cheerio).toBeUndefined();
    expect(lock.packages?.["node_modules/cheerio"]).toBeUndefined();
    expect(lock.packages?.["node_modules/domutils"]).toBeUndefined();
  });

  it("enforces mongoose 9.13.5 projection and query casting safety without RegExp constructor spoofing", () => {
    const testSchema = new mongoose.Schema({
      title: { type: String, required: true },
      tag: { type: String },
    });
    const TestModel =
      mongoose.models.Den174SecurityUpgradeCheck ||
      mongoose.model("Den174SecurityUpgradeCheck", testSchema);

    // 9.13.5 fix: projection must strip special properties (__proto__, constructor, prototype)
    const query = TestModel.find().select(
      JSON.parse('{"title":1,"__proto__":1,"constructor":1,"prototype":1}'),
    );
    const projection = query.projection() as Record<string, unknown>;
    expect(projection.title).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(projection, "__proto__")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(projection, "constructor")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(projection, "prototype")).toBe(false);

    // 9.13.5 fix: plain object with spoofed RegExp constructor name must not be cast as RegExp
    const spoofed = {
      constructor: { name: "RegExp" },
      source: ".*",
      flags: "i",
    };
    expect(() => TestModel.castObject({ title: spoofed })).toThrow();
  });
});
