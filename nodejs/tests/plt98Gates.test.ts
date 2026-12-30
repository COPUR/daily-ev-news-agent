import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeOidcIssuer } from "../src/security/oidcSecurityPolicy.js";
import {
  createJourneyConsoleTracker,
  isAllowedUnauthenticatedSecretsUrl,
  resolveJourneyBaseUrl,
} from "../scripts/journeySmoke.mjs";

const REPO_ROOT = path.resolve(process.cwd(), "..");
const TEMPLATES_SHA = "c23da44285ef376cea0b9b9218dbf4dca2e76b8a";

describe("PLT-98 CI quality gates", () => {
  it("wires all three reusable workflows SHA-pinned with read-only contents permission and visibility-based runner selection", () => {
    for (const file of [
      ".github/workflows/twelve-factor-lint.yml",
      ".github/workflows/test-first-evidence.yml",
      ".github/workflows/journey-gate.yml",
    ]) {
      const content = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
      expect(content).toContain("contents: read");
      expect(content).toContain(`@${TEMPLATES_SHA}`);
      expect(content).toContain(
        "runner: ${{ github.event.repository.private && 'copur-free' || 'ubuntu-latest' }}",
      );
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
    expect((compose.match(/^\s{4}mem_limit:\s*\S+/gm) || []).length).toBe(5);

    const baseline = fs.readFileSync(path.join(REPO_ROOT, ".12f-baseline"), "utf8");
    expect(baseline).not.toContain("CHECK|COMPOSE_NO_MEM|nodejs/docker-compose.yml");
  });

  it("scopes unauthenticated 401 console suppression strictly to /system/secrets without sticky latching", () => {
    expect(isAllowedUnauthenticatedSecretsUrl("http://localhost:8000/system/secrets")).toBe(true); // 12f-allow: unit test URL expectation
    expect(isAllowedUnauthenticatedSecretsUrl("http://localhost:8000/system/secrets?view=1")).toBe(true); // 12f-allow: unit test URL expectation
    expect(isAllowedUnauthenticatedSecretsUrl("http://localhost:8000/api/sources")).toBe(false); // 12f-allow: unit test URL expectation

    const tracker = createJourneyConsoleTracker();
    tracker.recordResponse(401, "http://localhost:8000/system/secrets"); // 12f-allow: unit test URL expectation
    tracker.recordConsole(
      "error",
      "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
      "http://localhost:8000/system/secrets", // 12f-allow: unit test URL expectation
    );
    expect(tracker.consoleErrors).toEqual([]);

    // Subsequent 401 from any other endpoint must NOT be suppressed by a sticky latch
    tracker.recordResponse(401, "http://localhost:8000/sources/page"); // 12f-allow: unit test URL expectation
    tracker.recordConsole(
      "error",
      "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
      "http://localhost:8000/sources/page", // 12f-allow: unit test URL expectation
    );
    expect(tracker.consoleErrors).toHaveLength(1);

    // Even when locationUrl is empty, a consumed /system/secrets 401 must not suppress another 401
    tracker.recordConsole(
      "error",
      "Failed to load resource: the server responded with a status of 401 (Unauthorized)",
    );
    expect(tracker.consoleErrors).toHaveLength(2);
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

  it("caps Node heap size via NODE_OPTIONS during Docker build to prevent OOM in 3g CI DinD", () => {
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, "nodejs/Dockerfile"), "utf8");
    expect(dockerfile).toMatch(
      /^RUN NODE_OPTIONS="--max-old-space-size=2048" npm run build$/m,
    );
  });
});
