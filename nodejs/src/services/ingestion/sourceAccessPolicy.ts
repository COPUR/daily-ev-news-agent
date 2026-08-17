import type { IngestionSource } from "./types.js";

export type SourceAccessState = "enabled" | "disabled";

export interface SourceAccessRule {
  sourceName: string;
  state: SourceAccessState;
  reasonCode: string;
  detail: string;
}

export interface SourceAccessApproval {
  approvedBy: string;
  approvedAt: string;
  signature: string;
}

export interface SourceAccessPolicy {
  policyId: string;
  environment: "canary" | "production";
  rules: SourceAccessRule[];
  approval?: SourceAccessApproval | null;
}

export interface SourceAccessDecision {
  allowed: boolean;
  state: SourceAccessState;
  policyId: string | null;
  reasonCode: string | null;
  detail: string | null;
}

function clean(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function validApproval(approval: SourceAccessApproval | null | undefined): boolean {
  if (!approval) return false;
  return clean(approval.approvedBy).length >= 3
    && Number.isFinite(Date.parse(clean(approval.approvedAt)))
    && /^human-approval:[A-Za-z0-9._:@-]{8,}$/.test(clean(approval.signature));
}

export function assertSourceAccessPolicy(policy: SourceAccessPolicy): void {
  if (!clean(policy.policyId)) throw new Error("Source access policy ID is required");
  if (!["canary", "production"].includes(policy.environment)) {
    throw new Error("Source access policy environment must be canary or production");
  }
  if (!Array.isArray(policy.rules)) throw new Error("Source access policy rules are required");

  const names = new Set<string>();
  for (const rule of policy.rules) {
    const sourceName = clean(rule.sourceName);
    if (!sourceName || names.has(sourceName)) throw new Error(`Duplicate or empty source access rule: ${sourceName}`);
    names.add(sourceName);
    if (!["enabled", "disabled"].includes(rule.state)) throw new Error(`Invalid source access state: ${sourceName}`);
    if (!clean(rule.reasonCode) || !clean(rule.detail)) throw new Error(`Incomplete source access rule: ${sourceName}`);
  }

  const hasDisablement = policy.rules.some((rule) => rule.state === "disabled");
  if (policy.environment === "production" && hasDisablement && !validApproval(policy.approval)) {
    throw new Error("Production source disablement requires an explicit human approval signature");
  }
}

export function evaluateSourceAccess(
  source: Pick<IngestionSource, "name">,
  policy?: SourceAccessPolicy | null,
): SourceAccessDecision {
  if (!policy) {
    return { allowed: true, state: "enabled", policyId: null, reasonCode: null, detail: null };
  }
  assertSourceAccessPolicy(policy);
  const rule = policy.rules.find((item) => clean(item.sourceName) === clean(source.name));
  if (!rule || rule.state === "enabled") {
    return {
      allowed: true,
      state: "enabled",
      policyId: policy.policyId,
      reasonCode: rule?.reasonCode ?? null,
      detail: rule?.detail ?? null,
    };
  }
  return {
    allowed: false,
    state: "disabled",
    policyId: policy.policyId,
    reasonCode: rule.reasonCode,
    detail: rule.detail,
  };
}
