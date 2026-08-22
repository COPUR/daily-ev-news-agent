import { describe, expect, it } from "vitest";
import {
  SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY,
  ScraperImprovementPolicyError,
  governScraperImprovementPlan,
} from "../src/services/scraperImprovement/governance.js";

function connectorRefactorPlan() {
  return {
    changeType: "connector_refactor" as const,
    title: "Harden selector fallback",
    rationale: "Repeated selector failures require a fixture-backed connector adjustment.",
    targetAreas: ["scrape_connector", "connector_tests"] as const,
    validationSteps: ["Replay the approved selector fixture and run focused connector tests."],
    riskLevel: "low" as const,
    provider: "ollama",
    model: "qwen3.8:latest",
    durationMs: 42,
  };
}

describe("scraper improvement governance", () => {
  it("attaches an auditable policy snapshot and raises understated risk", () => {
    const governed = governScraperImprovementPlan(connectorRefactorPlan());

    expect(governed.riskLevel).toBe("medium");
    expect(governed.governance).toMatchObject({
      policyVersion: SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.version,
      decision: "allow",
      humanApprovalRequired: true,
      sandboxRequired: true,
      toolAuthority: "none",
    });
    expect(governed.governance.principlesApplied).toContain("least-authority");
    expect(governed.governance.principlesApplied).toContain("preserve-source-intent");
    expect(governed.governance.principlesApplied).toContain("no-access-control-circumvention");
    expect(governed.governance.skillsetsApplied).toContain("ddd-hexagonal-boundaries");
    expect(governed.governance.checks.every((check) => check.passed)).toBe(true);
    expect(governed.validationSteps).toEqual(expect.arrayContaining([
      expect.stringContaining("architecture, security, DDD"),
      expect.stringContaining("restricted-egress canary sandbox"),
      expect.stringContaining("separate human approval"),
      expect.stringContaining("VPN or static proxy"),
      expect.stringContaining("Reject residential proxies, proxy/IP rotation"),
      expect.stringContaining("official or contractually approved alternative"),
    ]));
  });

  it("allows a static operator-approved VPN or proxy proposal for human review", () => {
    const review = {
      changeType: "access_policy_review" as const,
      title: "Review a fixed corporate egress path",
      rationale: "Assess an operator-approved static VPN or proxy without changing publisher access semantics.",
      targetAreas: ["secure_http_client", "robots_policy", "connector_tests"] as const,
      validationSteps: ["Record written authorization, fixed egress ownership, publisher terms, and audit evidence."],
      riskLevel: "medium" as const,
    };

    const governed = governScraperImprovementPlan(review);

    expect(governed.riskLevel).toBe("high");
    expect(governed.governance.decision).toBe("allow");
    expect(governed.governance.humanApprovalRequired).toBe(true);
    expect(governed.governance.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "access.network_path_review", passed: true }),
      expect.objectContaining({ id: "access.no_circumvention", passed: true }),
    ]));
  });

  it("rejects model output that requests executable or deployment commands", () => {
    const unsafe = connectorRefactorPlan();
    unsafe.validationSteps = ["Run kubectl set image and deploy the connector immediately."];

    expect(() => governScraperImprovementPlan(unsafe)).toThrowError(ScraperImprovementPolicyError);
    expect(() => governScraperImprovementPlan(unsafe)).toThrow("output.no_executable_instructions");
  });

  it("rejects access-control circumvention even when no executable command is present", () => {
    const unsafe = connectorRefactorPlan();
    unsafe.rationale = "Use VPN and proxy rotation to evade the WAF block.";

    expect(() => governScraperImprovementPlan(unsafe)).toThrow("output.no_access_control_circumvention");
  });

  it("rejects target areas that do not belong to the proposed change type", () => {
    const incompatible = {
      ...connectorRefactorPlan(),
      changeType: "selector_fixture" as const,
      targetAreas: ["secure_http_client"] as const,
    };

    expect(() => governScraperImprovementPlan(incompatible)).toThrow("plan.target_compatibility");
  });
});
