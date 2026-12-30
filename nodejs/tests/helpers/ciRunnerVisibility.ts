import fs from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";

export interface DirectWorkflowSpec {
  file: string;
  expectedDirectJobCount: number;
  expectedJobIds: readonly string[];
  requiredTriggers?: readonly string[];
}

export interface ReusableCallerSpec {
  file: string;
  jobId: string;
  expectedTemplateRef: string;
}

export const DIRECT_WORKFLOW_SPECS: readonly DirectWorkflowSpec[] = [
  {
    file: ".github/workflows/ci.yml",
    expectedDirectJobCount: 6,
    expectedJobIds: [
      "quality",
      "keycloak-dpop-contract",
      "eventing-smoke",
      "mongo-ha-drill",
      "docker-build",
      "compose-smoke",
    ],
    requiredTriggers: ["pull_request", "workflow_call"],
  },
  {
    file: ".github/workflows/codeql.yml",
    expectedDirectJobCount: 2,
    expectedJobIds: ["capability", "analyze"],
    requiredTriggers: ["schedule", "workflow_call"],
  },
  {
    file: ".github/workflows/release-images.yml",
    expectedDirectJobCount: 4,
    expectedJobIds: [
      "prepare",
      "build-platforms",
      "admit-and-promote",
      "cleanup-failed-candidate",
    ],
  },
  {
    file: ".github/workflows/secret-scan.yml",
    expectedDirectJobCount: 1,
    expectedJobIds: ["gitleaks"],
    requiredTriggers: ["schedule", "workflow_call"],
  },
  {
    file: ".github/workflows/shift-left-cve.yml",
    expectedDirectJobCount: 2,
    expectedJobIds: ["deps-secrets-0security", "images-sbom"],
  },
] as const;

export const REUSABLE_CALLER_SPECS: readonly ReusableCallerSpec[] = [
  {
    file: ".github/workflows/architect-approval.yml",
    jobId: "architect-approval",
    expectedTemplateRef:
      "COPUR/fintechbankx-platform-delivery-iac-cicd-templates/.github/workflows/architect-approval-on-head.yml@abb09d99481307aba2efb71a192bd7e10cb10955",
  },
  {
    file: ".github/workflows/journey-gate.yml",
    jobId: "journey-gate",
    expectedTemplateRef:
      "COPUR/fintechbankx-platform-delivery-iac-cicd-templates/.github/workflows/journey-gate.yml@c23da44285ef376cea0b9b9218dbf4dca2e76b8a",
  },
  {
    file: ".github/workflows/test-first-evidence.yml",
    jobId: "test-first-evidence",
    expectedTemplateRef:
      "COPUR/fintechbankx-platform-delivery-iac-cicd-templates/.github/workflows/test-first-evidence.yml@c23da44285ef376cea0b9b9218dbf4dca2e76b8a",
  },
  {
    file: ".github/workflows/twelve-factor-lint.yml",
    jobId: "twelve-factor-lint",
    expectedTemplateRef:
      "COPUR/fintechbankx-platform-delivery-iac-cicd-templates/.github/workflows/twelve-factor-lint.yml@c23da44285ef376cea0b9b9218dbf4dca2e76b8a",
  },
] as const;

export const REQUIRED_CHECK_NAMES: Readonly<Record<string, readonly string[]>> = {
  ".github/workflows/ci.yml": [
    "Quality (Node 24 LTS)",
    "Keycloak 26.7 DPoP Contract",
    "Eventing Topology Smoke (Kafka)",
    "MongoDB HA Drill (3-Member rs0)",
    "Docker Build",
    "Compose Smoke",
  ],
  ".github/workflows/codeql.yml": [
    "Code scanning availability",
    "Analyze JavaScript and TypeScript",
  ],
  ".github/workflows/secret-scan.yml": ["Gitleaks"],
  ".github/workflows/shift-left-cve.yml": [
    "shift-left / deps + secrets + 0security + base images",
    "shift-left / trivy image + SBOM",
  ],
};

export const PRIVATE_DIRECT_RUNNER = ["self-hosted", "linux", "copur-free"] as const;
export const PUBLIC_RUNNER = "ubuntu-latest";
export const PRIVATE_CALLER_RUNNER = "copur-free";

export type VisibilityContext = {
  repositoryPrivate?: boolean;
  vars?: Record<string, string | undefined>;
};

export type ParsedWorkflow = {
  file: string;
  raw: string;
  doc: Record<string, any>;
};

export function parseStrictWorkflow(repoRoot: string, relPath: string): ParsedWorkflow {
  const fullPath = path.join(repoRoot, relPath);
  const raw = fs.readFileSync(fullPath, "utf8");
  const document = parseDocument(raw, {
    maxAliasCount: 0,
    prettyErrors: true,
    uniqueKeys: true,
  });
  if (document.errors.length > 0) {
    throw new Error(
      `${relPath} YAML parse errors: ${document.errors.map((e) => e.message).join("; ")}`,
    );
  }
  return {
    file: relPath,
    raw,
    doc: document.toJS({ maxAliasCount: 0 }) as Record<string, any>,
  };
}

function evaluateAtom(token: string, ctx: VisibilityContext): unknown {
  const trimmed = token.trim();
  if (trimmed === "github.event.repository.private") {
    return ctx.repositoryPrivate;
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;

  const varMatch = trimmed.match(/^vars\.([A-Za-z_][A-Za-z0-9_]*)$/);
  if (varMatch) {
    return ctx.vars?.[varMatch[1]];
  }

  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }

  if (trimmed.startsWith("fromJSON(") && trimmed.endsWith(")")) {
    const inner = trimmed.slice("fromJSON(".length, -1).trim();
    if (inner.length >= 2 && inner.startsWith("'") && inner.endsWith("'")) {
      return JSON.parse(inner.slice(1, -1).replaceAll("''", "'"));
    }
  }

  throw new Error(`Unsupported GitHub Actions expression atom: ${trimmed}`);
}

function isTruthyGha(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0 || value === "") {
    return false;
  }
  return true;
}

export function evaluateGitHubActionsRunnerValue(
  rawValue: unknown,
  ctx: VisibilityContext,
): unknown {
  if (typeof rawValue !== "string") {
    return rawValue;
  }
  const trimmed = rawValue.trim();
  const exprMatch = trimmed.match(/^\$\{\{\s*([\s\S]+?)\s*\}\}$/);
  if (!exprMatch) {
    return rawValue;
  }

  const expr = exprMatch[1].trim();
  const orBranches = expr.split("||");
  let lastResult: unknown = undefined;

  for (const orBranch of orBranches) {
    const andTerms = orBranch.split("&&");
    let branchResult: unknown = true;
    for (const term of andTerms) {
      branchResult = evaluateAtom(term, ctx);
      if (!isTruthyGha(branchResult)) {
        break;
      }
    }
    lastResult = branchResult;
    if (isTruthyGha(branchResult)) {
      return branchResult;
    }
  }

  return lastResult;
}

export function isPaidOrDisallowedRunner(
  resolved: unknown,
  visibility: "public" | "private",
): boolean {
  const labels = Array.isArray(resolved)
    ? resolved.map((entry) => String(entry).toLowerCase())
    : [String(resolved ?? "").toLowerCase()];

  if (labels.length === 0 || labels.some((label) => !label)) {
    return true;
  }

  for (const label of labels) {
    if (
      label.startsWith("macos") ||
      label.startsWith("windows") ||
      /^ubuntu-[0-9.]+-arm/.test(label) ||
      /-cores\b/.test(label) ||
      /\b(?:large|xlarge|2xlarge|gpu)\b/.test(label)
    ) {
      return true;
    }
  }

  if (visibility === "public") {
    return labels.length !== 1 || labels[0] !== PUBLIC_RUNNER;
  }

  // Private repo must use free self-hosted copur-free (never GitHub-hosted ubuntu-latest)
  if (labels.includes("ubuntu-latest") || !labels.includes("copur-free")) {
    return true;
  }
  return false;
}

export function findHardcodedSelfHostedRunnerViolations(repoRoot: string): string[] {
  const violations: string[] = [];
  const allWorkflows = [
    ...DIRECT_WORKFLOW_SPECS.map((s) => s.file),
    ...REUSABLE_CALLER_SPECS.map((s) => s.file),
  ];

  for (const relPath of allWorkflows) {
    const parsed = parseStrictWorkflow(repoRoot, relPath);
    const jobs = parsed.doc.jobs || {};

    for (const [jobId, job] of Object.entries<any>(jobs)) {
      if (Object.hasOwn(job || {}, "runs-on")) {
        const runsOn = job["runs-on"];
        if (Array.isArray(runsOn)) {
          violations.push(`${relPath} job "${jobId}" uses static array runs-on: ${JSON.stringify(runsOn)}`);
        } else if (typeof runsOn === "string") {
          const isExpr = /^\$\{\{[\s\S]+\}\}$/.test(runsOn.trim());
          if (!isExpr) {
            violations.push(`${relPath} job "${jobId}" uses static literal runs-on: ${runsOn}`);
          } else if (!runsOn.includes("github.event.repository.private")) {
            violations.push(`${relPath} job "${jobId}" runs-on expression is not visibility-gated: ${runsOn}`);
          }
          if (runsOn.includes("vars.CI_RUNNER")) {
            violations.push(`${relPath} job "${jobId}" relies on vars.CI_RUNNER: ${runsOn}`);
          }
        }
      }

      if (job?.with && Object.hasOwn(job.with, "runner")) {
        const runner = job.with.runner;
        if (typeof runner !== "string" || !/^\$\{\{[\s\S]+\}\}$/.test(runner.trim())) {
          violations.push(`${relPath} job "${jobId}" uses hard-coded runner literal: ${JSON.stringify(runner)}`);
        } else {
          if (!runner.includes("github.event.repository.private")) {
            violations.push(`${relPath} job "${jobId}" runner input is not visibility-gated: ${runner}`);
          }
          if (runner.includes("vars.CI_RUNNER")) {
            violations.push(`${relPath} job "${jobId}" runner input relies on vars.CI_RUNNER: ${runner}`);
          }
        }
      }
    }
  }

  return violations;
}
