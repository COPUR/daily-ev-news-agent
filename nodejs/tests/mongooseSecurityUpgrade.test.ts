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

    expect(pkg.dependencies?.mongoose).toBe("^9.13.5");
    expect(lock.packages?.["node_modules/mongoose"]?.version).toBe("9.13.5");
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
