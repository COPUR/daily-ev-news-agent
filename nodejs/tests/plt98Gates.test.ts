import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeOidcIssuer } from "../src/security/oidcSecurityPolicy.js";
import { resolveJourneyBaseUrl } from "../scripts/journeySmoke.mjs";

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

  it("configures journey-gate.yml with node scripts/journeySmoke.mjs and self-path trigger", () => {
    const workflow = fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows/journey-gate.yml"),
      "utf8",
    );
    expect(workflow).toContain("journey-command: node scripts/journeySmoke.mjs");
    expect(workflow).toContain('".github/workflows/journey-gate.yml"');
  });

  it("defines quoted APP_NAME, HOST_PORT, and app healthcheck for compose journey gate", () => {
    const envExample = fs.readFileSync(path.join(REPO_ROOT, "nodejs/.env.example"), "utf8");
    expect(envExample).toMatch(/^APP_NAME="Daily EV News Agent \(Node\)"$/m);
    expect(envExample).toMatch(/^HOST_PORT=8000$/m);
    expect(envExample).toMatch(/^APP_PORT=8000$/m);

    const compose = fs.readFileSync(path.join(REPO_ROOT, "nodejs/docker-compose.yml"), "utf8");
    expect(compose).toContain("127.0.0.1:${HOST_PORT:-8000}:8000");
    expect(compose).toContain("APP_HOST: 0.0.0.0");
    expect(compose).toContain("healthcheck:");
    expect(compose).toContain("http://127.0.0.1:8000/health");
  });

  it("resolves journeySmoke base URL from BASE_URL or HOST_PORT", () => {
    expect(resolveJourneyBaseUrl({ BASE_URL: "http://localhost:18000/" })).toBe(
      "http://localhost:18000",
    );
    expect(resolveJourneyBaseUrl({ HOST_PORT: "9100" })).toBe("http://localhost:9100");
    expect(resolveJourneyBaseUrl({})).toBe("http://localhost:8000"); // 12f-allow: unit test expectation for fallback port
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
