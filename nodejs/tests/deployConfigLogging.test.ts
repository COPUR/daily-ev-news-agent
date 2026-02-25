import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("deployment logging defaults", () => {
  it("keeps kubernetes LOG_LEVEL at verbose", () => {
    const file = path.resolve(process.cwd(), "..", "deploy", "k8s", "configmap.yaml");
    const content = fs.readFileSync(file, "utf-8");
    expect(content).toMatch(/\n\s*LOG_LEVEL:\s*"verbose"\s*(\n|$)/);
  });
});
