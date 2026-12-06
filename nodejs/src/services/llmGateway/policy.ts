import crypto from "node:crypto";

export type LlmPolicyPhase = "prompt" | "response";
export type LlmPolicyClauseSeverity = "error" | "warning";

export interface LlmPolicyClauseResult {
  clauseId: string;
  phase: LlmPolicyPhase;
  category: "prereq" | "safety" | "quality";
  severity: LlmPolicyClauseSeverity;
  passed: boolean;
  message: string;
  details?: Record<string, unknown>;
}

export interface LlmPolicyEvaluation {
  phase: LlmPolicyPhase;
  allowed: boolean;
  blockedClauseIds: string[];
  clauses: LlmPolicyClauseResult[];
}

export interface LlmPolicyTextAudit {
  phase: LlmPolicyPhase;
  chars: number;
  sha256: string;
  preview: string;
  evaluation: LlmPolicyEvaluation;
}

export interface LlmPolicyAuditSnapshot {
  policyVersion: number;
  useCase: string;
  provider: string;
  model: string | null;
  endpointUrl: string | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  decision: "allow" | "blocked";
  prompt: LlmPolicyTextAudit;
  response: LlmPolicyTextAudit;
  requestSnapshot?: unknown;
  responseSnapshot?: unknown;
  metadata?: Record<string, unknown>;
}

export class LlmPolicyViolationError extends Error {
  constructor(
    public readonly phase: LlmPolicyPhase,
    public readonly blockedClauseIds: string[],
    public readonly clauses: LlmPolicyClauseResult[],
  ) {
    super(`LLM ${phase} policy rejected by clauses: ${blockedClauseIds.join(", ") || "none"}`);
    this.name = "LlmPolicyViolationError";
  }
}

const POLICY_VERSION = 1;
const DEFAULT_PROMPT_MAX_CHARS = 28_000;
const DEFAULT_RESPONSE_MAX_CHARS = 24_000;
const DEFAULT_PREVIEW_CHARS = 480;

const SENSITIVE_KEY_RE = /(^|_)(api[_-]?key|access[_-]?token|refresh[_-]?token|bearer[_-]?token|token|secret|password)($|_)/i;
const SENSITIVE_KEY_EXACT_RE = /^authorization$/i;
const KNOWN_TOKEN_RE = /(?<![A-Za-z0-9-])(?:hf_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/;
const JWT_RE = /([A-Za-z0-9_-]{12,})\.([A-Za-z0-9_-]{12,})\.([A-Za-z0-9_-]{12,})/;
const BASE64ISH_RE = /[A-Za-z0-9%+/_=-]{48,}/;
const HTTP_URL_RE = /https?:\/\/[^\s<>"'`]+/gi;

function normalizeText(value: unknown): string {
  return String(value ?? "").trim();
}

function sha256Text(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_EXACT_RE.test(key) || SENSITIVE_KEY_RE.test(key);
}

function looksLikeUrl(value: string): boolean {
  return /^https?:\/\//i.test(value) || /^www\./i.test(value);
}

function tokenClassCount(value: string): number {
  const classes = [
    /[a-z]/.test(value),
    /[A-Z]/.test(value),
    /[0-9]/.test(value),
    /[%+/_=-]/.test(value),
  ];
  return classes.filter(Boolean).length;
}

function looksLikeSecretValue(value: string): boolean {
  const normalized = value.trim();
  if (!normalized || looksLikeUrl(normalized)) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(normalized)) return false;
  if (/^[0-9a-f]{32}$/i.test(normalized) || /^[0-9a-f]{40}$/i.test(normalized) || /^[0-9a-f]{64}$/i.test(normalized)) return false;
  if (KNOWN_TOKEN_RE.test(normalized)) return true;
  if (JWT_RE.test(normalized) && normalized.length >= 60) return true;
  const base64ishClassCount = tokenClassCount(normalized);
  if (
    BASE64ISH_RE.test(normalized)
    && base64ishClassCount >= 3
    && !normalized.includes("{")
    && !normalized.includes("[")
    && !normalized.includes("://")
  ) {
    return true;
  }
  return false;
}

function redactAuditValue(value: unknown): unknown {
  if (value == null) return value;
  if (typeof value === "string") {
    return looksLikeSecretValue(value) ? "[REDACTED]" : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactAuditValue(item));
  }
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      output[key] = isSensitiveKey(key) ? "[REDACTED]" : redactAuditValue(val);
    }
    return output;
  }
  return value;
}

function safePreview(value: string, maxChars = DEFAULT_PREVIEW_CHARS): string {
  const compact = value.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars)}...`;
}

function collectSecretFindings(text: string): string[] {
  const findings = new Set<string>();

  const knownMatches = text.match(new RegExp(KNOWN_TOKEN_RE, "g")) || [];
  for (const match of knownMatches) {
    findings.add(`known_token:${match.slice(0, 6)}...`);
    if (findings.size >= 5) return [...findings];
  }

  const jwtMatches = text.match(new RegExp(JWT_RE, "g")) || [];
  for (const match of jwtMatches) {
    findings.add(`jwt_like:${match.slice(0, 8)}...`);
    if (findings.size >= 5) return [...findings];
  }

  const urlMatches = text.match(new RegExp(HTTP_URL_RE.source, "gi")) || [];
  for (const match of urlMatches) {
    const candidate = match.replace(/[),.;!?]+$/, "");
    try {
      const parsed = new URL(candidate);
      for (const [key, value] of parsed.searchParams) {
        if (value && isSensitiveKey(key)) {
          findings.add(`sensitive_url_parameter:${key.toLowerCase()}`);
          if (findings.size >= 5) return [...findings];
        }
      }
    } catch {
      // Malformed URLs remain untrusted text and are scanned below.
    }
  }

  const textWithoutUrls = text.replace(new RegExp(HTTP_URL_RE.source, "gi"), " ");
  const base64Matches = textWithoutUrls.match(new RegExp(BASE64ISH_RE, "g")) || [];
  for (const match of base64Matches) {
    if (looksLikeSecretValue(match)) {
      findings.add(`base64_like:${match.slice(0, 8)}...`);
      if (findings.size >= 5) return [...findings];
    }
  }

  return [...findings];
}

function evaluateTextPolicy(args: {
  phase: LlmPolicyPhase;
  text: string;
  maxChars: number;
}): LlmPolicyEvaluation {
  const text = String(args.text || "");
  const trimmed = text.trim();
  const clauses: LlmPolicyClauseResult[] = [];

  clauses.push({
    clauseId: `${args.phase}.prereq.non_empty`,
    phase: args.phase,
    category: "prereq",
    severity: "error",
    passed: trimmed.length > 0,
    message: `${args.phase} must not be empty`,
    details: { chars: text.length },
  });

  clauses.push({
    clauseId: `${args.phase}.prereq.max_chars`,
    phase: args.phase,
    category: "prereq",
    severity: "error",
    passed: text.length <= args.maxChars,
    message: `${args.phase} exceeds max length`,
    details: { chars: text.length, maxChars: args.maxChars },
  });

  const secretFindings = collectSecretFindings(text);
  clauses.push({
    clauseId: `${args.phase}.safety.no_secret_literals`,
    phase: args.phase,
    category: "safety",
    severity: "error",
    passed: secretFindings.length === 0,
    message: `${args.phase} contains secret-like literal(s)`,
    details: secretFindings.length ? { findings: secretFindings } : undefined,
  });

  if (args.phase === "response") {
    clauses.push({
      clauseId: "response.quality.code_fence_warning",
      phase: "response",
      category: "quality",
      severity: "warning",
      passed: !/```/.test(text),
      message: "response contains markdown code fences",
    });
  }

  const blockedClauseIds = clauses
    .filter((clause) => clause.severity === "error" && !clause.passed)
    .map((clause) => clause.clauseId);

  return {
    phase: args.phase,
    allowed: blockedClauseIds.length === 0,
    blockedClauseIds,
    clauses,
  };
}

function toTextAudit(args: {
  phase: LlmPolicyPhase;
  text: string;
  maxChars: number;
}): LlmPolicyTextAudit {
  const text = String(args.text || "");
  const evaluation = evaluateTextPolicy({
    phase: args.phase,
    text,
    maxChars: args.maxChars,
  });

  return {
    phase: args.phase,
    chars: text.length,
    sha256: sha256Text(text),
    preview: safePreview(text),
    evaluation,
  };
}

export function buildPromptPolicyAudit(args: {
  text: string;
  maxChars?: number;
}): LlmPolicyTextAudit {
  return toTextAudit({
    phase: "prompt",
    text: args.text,
    maxChars: Math.max(1_000, Math.floor(Number(args.maxChars || DEFAULT_PROMPT_MAX_CHARS))),
  });
}

export function buildResponsePolicyAudit(args: {
  text: string;
  maxChars?: number;
}): LlmPolicyTextAudit {
  return toTextAudit({
    phase: "response",
    text: args.text,
    maxChars: Math.max(1_000, Math.floor(Number(args.maxChars || DEFAULT_RESPONSE_MAX_CHARS))),
  });
}

export function assertPolicyAllowed(audit: LlmPolicyTextAudit): void {
  if (audit.evaluation.allowed) return;
  throw new LlmPolicyViolationError(
    audit.phase,
    audit.evaluation.blockedClauseIds,
    audit.evaluation.clauses,
  );
}

export function createLlmPolicyAuditSnapshot(args: {
  useCase: string;
  provider: string;
  model?: string | null;
  endpointUrl?: string | null;
  startedAtMs: number;
  finishedAtMs?: number;
  prompt: LlmPolicyTextAudit;
  response: LlmPolicyTextAudit;
  requestPayload?: unknown;
  responsePayload?: unknown;
  metadata?: Record<string, unknown>;
}): LlmPolicyAuditSnapshot {
  const finishedAtMs = Math.max(args.startedAtMs, Number(args.finishedAtMs || Date.now()));
  const blocked = !args.prompt.evaluation.allowed || !args.response.evaluation.allowed;

  return {
    policyVersion: POLICY_VERSION,
    useCase: normalizeText(args.useCase) || "llm.gateway",
    provider: normalizeText(args.provider) || "unknown",
    model: normalizeText(args.model || "") || null,
    endpointUrl: normalizeText(args.endpointUrl || "") || null,
    startedAt: new Date(args.startedAtMs).toISOString(),
    finishedAt: new Date(finishedAtMs).toISOString(),
    durationMs: Math.max(0, finishedAtMs - args.startedAtMs),
    decision: blocked ? "blocked" : "allow",
    prompt: args.prompt,
    response: args.response,
    requestSnapshot: args.requestPayload == null ? undefined : redactAuditValue(args.requestPayload),
    responseSnapshot: args.responsePayload == null ? undefined : redactAuditValue(args.responsePayload),
    metadata: args.metadata ? (redactAuditValue(args.metadata) as Record<string, unknown>) : undefined,
  };
}

export function llmPolicyVersion(): number {
  return POLICY_VERSION;
}
