import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeOidcIssuer } from "../src/security/oidcSecurityPolicy.js";

const REPO_ROOT = path.resolve(process.cwd(), "..");
const TEMPLATES_SHA = "c23da44285ef376cea0b9b9218dbf4dca2e76b8a";

describe("PLT-98 CI quality gates", () => {
  it("wires all three reusable workflows SHA-pinned with read-only contents permission", () => {
    for (const file of [
      ".github/workflows/twelve-factor-lint.yml",
      ".github/workflows/test-first-evidence.yml",
      ".github/workflows/journey-gate.yml",
    ]) {
      const content = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
      expect(content).toContain("contents: read");
      expect(content).toContain(`@${TEMPLATES_SHA}`);
    }
  });

  it("keeps .12f-baseline free of unguarded return-true predicates", () => {
    const baseline = fs.readFileSync(path.join(REPO_ROOT, ".12f-baseline"), "utf8");
    expect(baseline).not.toMatch(/return true;\s*$/m);
  });

  it("permits loopback OIDC issuer only when allowHttpLoopback is enabled", () => {
    expect(
      normalizeOidcIssuer("http://localhost:8080/realms/ev", { allowHttpLoopback: true }),
    ).toBe("http://localhost:8080/realms/ev");
    expect(() => normalizeOidcIssuer("http://localhost:8080/realms/ev")).toThrow(
      /must use HTTPS/i,
    );
  });
});
