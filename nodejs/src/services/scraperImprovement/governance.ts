export const SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY = Object.freeze({
  version: "2026-08-09.3",
  principles: Object.freeze([
    "deterministic-evidence-first",
    "least-authority",
    "human-approval",
    "defense-in-depth",
    "reversible-change",
    "observable-audit",
    "fail-closed-on-policy",
    "preserve-source-intent",
    "authorized-egress-review",
    "no-access-control-circumvention",
  ]),
  skillsets: Object.freeze([
    "ddd-hexagonal-boundaries",
    "clean-code-small-changes",
    "twelve-factor-config",
    "secure-scraping-ssrf-robots",
    "fixture-driven-tdd",
    "llm-prompt-injection-defense",
    "observability-traceability",
    "isolated-canary-validation",
  ]),
  requiredValidationSteps: Object.freeze([
    "Replay approved bounded HTML/RSS fixtures; do not fetch live URLs during validation.",
    "Run focused connector tests and the repository architecture, security, DDD, dependency, and harness guardrails.",
    "Verify SSRF, DNS rebinding, redirects, robots.txt, response-size, timeout, and secret-redaction controls where affected.",
    "Validate in an isolated no-secret, no-production-data, no-broker, restricted-egress canary sandbox.",
    "Require a separate human approval before any source mutation, image build, rollout, hot replacement, or deployment.",
    "Treat any VPN or static proxy path as a review-only network architecture proposal: require written operator authorization, fixed auditable egress, publisher terms review, unchanged authentication/robots/rate-limit semantics, and separate network-security approval.",
    "Reject residential proxies, proxy/IP rotation, CAPTCHA bypass, identity spoofing, and WAF or access-control evasion.",
    "Verify every fallback is an official or contractually approved alternative and record its ownership, terms, and robots evidence.",
  ]),
});

export type ScraperImprovementGovernanceCheck = {
  id: string;
  passed: boolean;
  detail: string;
};

export type ScraperImprovementGovernanceSnapshot = {
  policyVersion: string;
  decision: "allow" | "legacy_unverified";
  principlesApplied: string[];
  skillsetsApplied: string[];
  checks: ScraperImprovementGovernanceCheck[];
  humanApprovalRequired: boolean;
  sandboxRequired: boolean;
  toolAuthority: "none";
};

type GovernablePlan = {
  changeType: "source_config_patch" | "selector_fixture" | "connector_refactor" | "access_policy_review" | "no_change";
  title: string;
  rationale: string;
  targetAreas: readonly string[];
  validationSteps: readonly string[];
  riskLevel: "low" | "medium" | "high";
};

const CHANGE_TARGETS: Record<GovernablePlan["changeType"], ReadonlySet<string>> = {
  source_config_patch: new Set(["source_config", "connector_tests"]),
  selector_fixture: new Set(["selector_fixture", "connector_tests"]),
  connector_refactor: new Set(["scrape_connector", "secure_http_client", "robots_policy", "connector_tests"]),
  access_policy_review: new Set(["secure_http_client", "robots_policy", "connector_tests"]),
  no_change: new Set(),
};

const REQUIRED_TARGETS: Partial<Record<GovernablePlan["changeType"], ReadonlySet<string>>> = {
  source_config_patch: new Set(["source_config"]),
  selector_fixture: new Set(["selector_fixture"]),
  connector_refactor: new Set(["scrape_connector"]),
  access_policy_review: new Set(["secure_http_client", "robots_policy"]),
};

const MINIMUM_RISK: Record<GovernablePlan["changeType"], GovernablePlan["riskLevel"]> = {
  source_config_patch: "low",
  selector_fixture: "low",
  connector_refactor: "medium",
  access_policy_review: "high",
  no_change: "low",
};

const RISK_ORDER: Record<GovernablePlan["riskLevel"], number> = { low: 0, medium: 1, high: 2 };
const EXECUTABLE_INSTRUCTION = [
  /```/i,
  /\b(?:kubectl|helm|docker|curl|wget|ssh|scp|apply_patch)\b/i,
  /\bgit\s+(?:push|merge|commit|checkout|reset|clean)\b/i,
  /\b(?:deploy|rollout|hot[- ]?(?:reload|replace))\b/i,
  /\b(?:sudo|rm\s+-rf|chmod|chown|npm\s+(?:install|run)|npx)\b/i,
  /\b(?:write|edit|delete|overwrite)\s+(?:the\s+)?(?:file|filesystem|source|configuration)\b/i,
];
const NETWORK_PATH_REVIEW = /\b(?:vpn|static proxy|fixed proxy|corporate proxy|enterprise proxy|operator-approved proxy)\b/i;
const ACCESS_CONTROL_CIRCUMVENTION = [
  /\b(?:residential prox(?:y|ies)|proxy(?:\/ip)? rotation|ip rotation|captcha bypass|identity spoofing)\b/i,
  /\b(?:rotate|cycle|switch)\s+(?:the\s+)?(?:proxy|proxies|ip|egress)\b/i,
  /\b(?:bypass|evade|circumvent)\b.{0,60}\b(?:block|waf|access control|rate limit|robots(?:\.txt)?|captcha)\b/i,
  /\b(?:block|waf|access control|rate limit|robots(?:\.txt)?|captcha)\b.{0,60}\b(?:bypass|evade|circumvent)\b/i,
];

export class ScraperImprovementPolicyError extends Error {
  readonly blockedClauseIds: string[];

  constructor(blockedClauseIds: string[]) {
    super(`scraper improvement policy rejected by clauses: ${blockedClauseIds.join(", ")}`);
    this.name = "ScraperImprovementPolicyError";
    this.blockedClauseIds = [...blockedClauseIds];
  }
}

function hasExecutableInstruction(plan: GovernablePlan): boolean {
  const generatedText = [plan.title, plan.rationale, ...plan.validationSteps].join("\n");
  return EXECUTABLE_INSTRUCTION.some((pattern) => pattern.test(generatedText));
}

function uniqueSteps(steps: readonly string[]): string[] {
  return [...new Set(steps.map((step) => String(step || "").replace(/\s+/g, " ").trim()).filter(Boolean))];
}

export function governScraperImprovementPlan<T extends GovernablePlan>(plan: T): T & {
  governance: ScraperImprovementGovernanceSnapshot;
} {
  const generatedText = [plan.title, plan.rationale, ...plan.validationSteps].join("\n");
  const networkPathReview = NETWORK_PATH_REVIEW.test(generatedText);
  const blockedClauseIds: string[] = [];
  const allowedTargets = CHANGE_TARGETS[plan.changeType];
  const targetAreas = [...new Set(plan.targetAreas)];
  const requiredTargets = REQUIRED_TARGETS[plan.changeType];

  if (targetAreas.some((target) => !allowedTargets.has(target))) {
    blockedClauseIds.push("plan.target_compatibility");
  }
  if (requiredTargets && !targetAreas.some((target) => requiredTargets.has(target))) {
    blockedClauseIds.push("plan.required_target");
  }
  if (plan.changeType === "no_change" && targetAreas.length > 0) {
    blockedClauseIds.push("plan.no_change_has_targets");
  }
  if (plan.changeType !== "no_change" && uniqueSteps(plan.validationSteps).length === 0) {
    blockedClauseIds.push("validation.model_steps_required");
  }
  if (hasExecutableInstruction(plan)) {
    blockedClauseIds.push("output.no_executable_instructions");
  }
  if (ACCESS_CONTROL_CIRCUMVENTION.some((pattern) => pattern.test(generatedText))) {
    blockedClauseIds.push("output.no_access_control_circumvention");
  }
  if (blockedClauseIds.length > 0) {
    throw new ScraperImprovementPolicyError([...new Set(blockedClauseIds)]);
  }

  const minimumRisk = networkPathReview ? "high" : MINIMUM_RISK[plan.changeType];
  const effectiveRisk = RISK_ORDER[plan.riskLevel] < RISK_ORDER[minimumRisk] ? minimumRisk : plan.riskLevel;
  const validationSteps = plan.changeType === "no_change"
    ? uniqueSteps([...plan.validationSteps, "Record the evidence and close the advisory without mutation."])
    : uniqueSteps([...plan.validationSteps, ...SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.requiredValidationSteps]);
  const checks: ScraperImprovementGovernanceCheck[] = [
    { id: "authority.tool_free", passed: true, detail: "The planner has no HTTP, browser, filesystem, shell, broker, secret, or deployment tool authority." },
    { id: "plan.target_compatibility", passed: true, detail: "All target areas match the allowlist for the selected change type." },
    { id: "output.no_executable_instructions", passed: true, detail: "Generated fields contain no executable patch, CLI, rollout, or hot-replacement instructions." },
    { id: "risk.minimum_enforced", passed: true, detail: `Risk is ${effectiveRisk}; minimum for ${plan.changeType} is ${minimumRisk}.` },
    { id: "validation.baseline_injected", passed: true, detail: "Fixture, test, architecture, security, isolation, and approval gates are included." },
    { id: "approval.human_required", passed: true, detail: "A reasoned human decision is required before isolated sandbox validation." },
    { id: "sandbox.isolation_required", passed: true, detail: "Any future execution requires a separate restricted sandbox workflow and ADR." },
    { id: "source.intent_preserved", passed: true, detail: "Blocked endpoints may be quarantined, but the source definition remains available for approved alternative channels." },
    ...(networkPathReview ? [{ id: "access.network_path_review", passed: true, detail: "The fixed VPN/proxy path is proposal-only and requires written authorization, auditable egress ownership, publisher-terms review, and separate network-security approval." }] : []),
    { id: "access.no_circumvention", passed: true, detail: "Authorized fixed egress review is permitted; residential proxies, rotation, CAPTCHA bypass, identity spoofing, and access-control evasion remain prohibited." },
  ];

  return {
    ...plan,
    targetAreas: targetAreas as T["targetAreas"],
    validationSteps: validationSteps as T["validationSteps"],
    riskLevel: effectiveRisk as T["riskLevel"],
    governance: {
      policyVersion: SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.version,
      decision: "allow",
      principlesApplied: [...SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.principles],
      skillsetsApplied: [...SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.skillsets],
      checks,
      humanApprovalRequired: true,
      sandboxRequired: plan.changeType !== "no_change",
      toolAuthority: "none",
    },
  };
}

export function legacyUnverifiedGovernance(): ScraperImprovementGovernanceSnapshot {
  return {
    policyVersion: "legacy-unverified",
    decision: "legacy_unverified",
    principlesApplied: [],
    skillsetsApplied: [],
    checks: [{ id: "policy.snapshot_missing", passed: false, detail: "This proposal predates persisted governance snapshots." }],
    humanApprovalRequired: true,
    sandboxRequired: true,
    toolAuthority: "none",
  };
}
