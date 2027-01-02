import { createHash } from "node:crypto";
import { env } from "../../config/env.js";
import {
  EventEnvelopeContractError,
  translateLegacyEventEnvelope,
} from "../eventing/contractRegistry.js";
import type { ScraperImprovementProposal } from "./application.js";
import {
  SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC,
  type ScraperImprovementImplementationRequestedPayload,
} from "./events.js";
import { SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY } from "./governance.js";

export const RESTRICTED_CONSUMER_IO_BUDGETS = {
  consume: { maxReads: 3, maxWrites: 3 },
} as const;

export const BOUNDED_TEST_LIMITS = {
  maxDurationMs: 60_000,
  maxTestFiles: 10,
} as const;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const TARGET_AREA_ALLOWED_PATH_PREFIXES: Record<
  Exclude<ScraperImprovementProposal["targetAreas"][number], never>,
  readonly string[]
> = {
  source_config: ["nodejs/config/"],
  selector_fixture: ["nodejs/tests/fixtures/"],
  scrape_connector: ["nodejs/src/services/connectors/", "nodejs/src/services/ingestion/"],
  secure_http_client: ["nodejs/src/security/"],
  robots_policy: ["nodejs/src/services/ingestion/sourceAccessPolicy.ts"],
  connector_tests: ["nodejs/tests/"],
};

export type RestrictedImplementationErrorCode =
  | "consumer_disabled"
  | "invalid_implementation_event"
  | "policy_mismatch"
  | "unsafe_patch_path"
  | "bounded_tests_failed"
  | "inbox_conflict";

/** Error raised by the restricted scraper-improvement implementation consumer. */
export class RestrictedImplementationError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: RestrictedImplementationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RestrictedImplementationError";
  }
}

export interface RestrictedImplementationRequestedEvent {
  eventId: string;
  idempotencyKey: string;
  topic: string;
  key: string;
  aggregateId: string;
  correlationId: string;
  schemaVersion?: number;
  aggregateVersion?: number | null;
  /** @deprecated Overlap-period legacy alias; validated against explicit schemaVersion/aggregateVersion. */
  version?: number;
  occurredAt: string;
  payload: ScraperImprovementImplementationRequestedPayload;
}

export interface ImmutablePatchArtifact {
  artifactId: string;
  sha256: string;
  bytes: number;
  touchedPaths: string[];
  immutable: true;
}

export interface BoundedTestSummary {
  passed: boolean;
  executedFiles: number;
  durationMs: number;
  maxDurationMs: number;
  maxTestFiles: number;
}

export interface RestrictedImplementationAuditEvidence {
  proposalId: string;
  implementationRequestId: string;
  approvedBy: string;
  policyVersion: string;
  baseCommitSha: string;
  patchSha256: string;
  touchedPaths: string[];
  boundedTests: BoundedTestSummary;
  crashRecovered: boolean;
  deploymentAuthority: false;
  canDeploy: false;
  recordedAt: string;
}

export interface RestrictedImplementationOutcome {
  status: "succeeded";
  proposalId: string;
  implementationRequestId: string;
  deduplicated: boolean;
  crashRecovered: boolean;
  deploymentAuthority: false;
  canDeploy: false;
  patchArtifact: ImmutablePatchArtifact;
  auditEvidence: RestrictedImplementationAuditEvidence;
}

export interface RestrictedImplementationTelemetryEvent {
  op: "consume";
  durationMs: number;
  ioReads: number;
  ioWrites: number;
  ok: boolean;
  errorCode: string | null;
}

export type InboxClaimDecision =
  | { kind: "claimed"; claimId: string; crashRecovered: boolean }
  | { kind: "completed"; outcome: RestrictedImplementationOutcome }
  | { kind: "in_flight" };

export interface RestrictedImplementationInboxPort {
  claim(input: {
    inboxKey: string;
    consumerId: string;
    leaseTtlMs: number;
    now: Date;
  }): Promise<InboxClaimDecision>;
  complete(claimId: string, outcome: RestrictedImplementationOutcome): Promise<void>;
  fail(claimId: string, errorCode: string): Promise<void>;
}

export interface RestrictedWorktreePort {
  createIsolatedWorktree(input: {
    worktreeId: string;
    baseCommitSha: string;
    allowedTargetAreas: readonly string[];
  }): Promise<{ worktreePath: string; baseCommitSha: string }>;
  generateImmutablePatch(input: {
    worktreePath: string;
    event: RestrictedImplementationRequestedEvent;
  }): Promise<{ artifactId: string; diff: string; touchedPaths: string[]; immutable: boolean }>;
  runBoundedTests(input: {
    worktreePath: string;
    maxDurationMs: number;
    maxTestFiles: number;
  }): Promise<BoundedTestSummary>;
  cleanupWorktree(worktreePath: string): Promise<void>;
}

/** Deterministic in-memory inbox with lease-TTL crash recovery for unit/BDD verification. */
export class InMemoryRestrictedImplementationInbox implements RestrictedImplementationInboxPort {
  private readonly records = new Map<
    string,
    {
      claimId: string;
      status: "running" | "succeeded" | "failed";
      consumerId: string;
      claimedAtMs: number;
      leaseTtlMs: number;
      outcome?: RestrictedImplementationOutcome;
    }
  >();

  async seedStaleRunningClaim(input: {
    inboxKey: string;
    consumerId: string;
    claimedAt: string;
  }): Promise<void> {
    this.records.set(input.inboxKey, {
      claimId: `stale-${input.inboxKey}`,
      status: "running",
      consumerId: input.consumerId,
      claimedAtMs: Date.parse(input.claimedAt),
      leaseTtlMs: 60_000,
    });
  }

  async claim(input: {
    inboxKey: string;
    consumerId: string;
    leaseTtlMs: number;
    now: Date;
  }): Promise<InboxClaimDecision> {
    const nowMs = input.now.getTime();
    const existing = this.records.get(input.inboxKey);
    if (existing) {
      if (existing.status === "succeeded" && existing.outcome) {
        return { kind: "completed", outcome: existing.outcome };
      }
      if (existing.status === "running" && nowMs - existing.claimedAtMs < input.leaseTtlMs) {
        return { kind: "in_flight" };
      }
    }
    const crashRecovered = existing?.status === "running";
    const claimId = `${input.inboxKey}:${input.consumerId}:${nowMs}`;
    this.records.set(input.inboxKey, {
      claimId,
      status: "running",
      consumerId: input.consumerId,
      claimedAtMs: nowMs,
      leaseTtlMs: input.leaseTtlMs,
    });
    return { kind: "claimed", claimId, crashRecovered };
  }

  async complete(claimId: string, outcome: RestrictedImplementationOutcome): Promise<void> {
    for (const [key, rec] of this.records.entries()) {
      if (rec.claimId === claimId) {
        this.records.set(key, { ...rec, status: "succeeded", outcome });
        return;
      }
    }
  }

  async fail(claimId: string, _errorCode: string): Promise<void> {
    for (const [key, rec] of this.records.entries()) {
      if (rec.claimId === claimId) {
        this.records.set(key, { ...rec, status: "failed" });
        return;
      }
    }
  }
}

export function resolveScraperConsumerEnabled(
  optionsEnabled?: boolean,
  source: Record<string, string | undefined> = process.env,
): boolean {
  if (optionsEnabled !== undefined) return Boolean(optionsEnabled);
  if (Object.prototype.hasOwnProperty.call(source, "SCRAPER_IMPROVEMENT_CONSUMER_ENABLED")) {
    return String(source.SCRAPER_IMPROVEMENT_CONSUMER_ENABLED ?? "").trim().toLowerCase() === "true";
  }
  return env.SCRAPER_IMPROVEMENT_CONSUMER_ENABLED;
}

function assertSafeText(raw: unknown, field: string, maxLen = 160): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || /[\u0000-\u001F\u007F]/.test(value) || value.length > maxLen || FORBIDDEN_KEYS.has(value)) {
    throw new RestrictedImplementationError(400, "invalid_implementation_event", `Invalid ${field}`);
  }
  return value;
}

function assertTouchedPathsAllowed(
  touchedPaths: readonly string[],
  targetAreas: readonly ScraperImprovementProposal["targetAreas"][number][],
): string[] {
  if (!Array.isArray(touchedPaths) || touchedPaths.length === 0 || touchedPaths.length > BOUNDED_TEST_LIMITS.maxTestFiles) {
    throw new RestrictedImplementationError(403, "unsafe_patch_path", "Touched paths must be non-empty and bounded");
  }
  const prefixes = targetAreas.flatMap((area) => TARGET_AREA_ALLOWED_PATH_PREFIXES[area] || []);
  const normalized: string[] = [];
  for (const rawPath of touchedPaths) {
    const clean = String(rawPath ?? "").trim();
    if (
      !clean ||
      clean.startsWith("/") ||
      clean.includes("\\") ||
      clean.includes("..") ||
      /[\u0000-\u001F\u007F]/.test(clean) ||
      !prefixes.some((prefix) => clean.startsWith(prefix))
    ) {
      throw new RestrictedImplementationError(
        403,
        "unsafe_patch_path",
        `Patch path '${clean}' is outside allowed targetAreas`,
      );
    }
    normalized.push(clean);
  }
  return normalized;
}

/**
 * Restricted consumer for `scraper.improvement.implementation.requested.v1` (PLAT-006 / ADR-0014).
 * Enforces fail-closed kill switch, durable inbox idempotency & crash recovery, isolated worktree
 * containment, SHA-256 immutable patch artifacts, bounded tests, and zero deployment authority.
 */
export class RestrictedImplementationConsumer {
  private readonly enabled: boolean;
  private readonly consumerId: string;
  private readonly leaseTtlMs: number;
  private readonly baseCommitSha: string;
  private readonly telemetry?: (event: RestrictedImplementationTelemetryEvent) => void;

  constructor(
    private readonly inbox: RestrictedImplementationInboxPort,
    private readonly worktree: RestrictedWorktreePort,
    private readonly now: () => Date = () => new Date(),
    options: {
      enabled?: boolean;
      consumerId?: string;
      leaseTtlMs?: number;
      baseCommitSha?: string;
      telemetry?: (event: RestrictedImplementationTelemetryEvent) => void;
    } = {},
  ) {
    this.enabled = resolveScraperConsumerEnabled(options.enabled);
    this.consumerId = options.consumerId ?? "restricted-consumer-default";
    this.leaseTtlMs = options.leaseTtlMs ?? 300_000;
    this.baseCommitSha = options.baseCommitSha ?? "0000000000000000000000000000000000000000";
    this.telemetry = options.telemetry;
  }

  async consume(event: RestrictedImplementationRequestedEvent): Promise<RestrictedImplementationOutcome> {
    const startMs = Date.now();
    let ioReads = 0;
    let ioWrites = 0;
    let claimId: string | null = null;
    let worktreePath: string | null = null;

    try {
      if (!this.enabled) {
        throw new RestrictedImplementationError(
          503,
          "consumer_disabled",
          "Restricted scraper improvement consumer is disabled (SCRAPER_IMPROVEMENT_CONSUMER_ENABLED=false)",
        );
      }
      if (!event || event.topic !== SCRAPER_IMPROVEMENT_IMPLEMENTATION_REQUESTED_TOPIC) {
        throw new RestrictedImplementationError(400, "invalid_implementation_event", "Unexpected topic");
      }
      if (
        env.EVENT_ENVELOPE_VERSION_MODE === "strict"
        || event.schemaVersion !== undefined
        || event.aggregateVersion !== undefined
        || event.version !== undefined
      ) {
        try {
          translateLegacyEventEnvelope(event, { mode: env.EVENT_ENVELOPE_VERSION_MODE });
        } catch (error) {
          const message = error instanceof EventEnvelopeContractError
            ? `${error.code}: ${error.message}`
            : "Invalid event envelope version metadata";
          throw new RestrictedImplementationError(400, "invalid_implementation_event", message);
        }
      }
      const idempotencyKey = assertSafeText(event.idempotencyKey, "idempotencyKey", 200);
      const proposalId = assertSafeText(event.payload?.proposalId, "proposalId", 128);
      const requestId = assertSafeText(event.payload?.implementationRequestId, "implementationRequestId", 128);
      const approvedBy = assertSafeText(event.payload?.approvedBy, "approvedBy", 128);
      const policyVersion = assertSafeText(event.payload?.policyVersion, "policyVersion", 64);
      if (policyVersion !== SCRAPER_IMPROVEMENT_GOVERNANCE_POLICY.version) {
        throw new RestrictedImplementationError(403, "policy_mismatch", `Stale policy version '${policyVersion}'`);
      }
      if (event.payload.changeType === "no_change") {
        throw new RestrictedImplementationError(400, "invalid_implementation_event", "no_change requires no execution");
      }
      const targetAreas = Array.isArray(event.payload.targetAreas) ? event.payload.targetAreas : [];
      if (targetAreas.length === 0 || targetAreas.some((area) => !(area in TARGET_AREA_ALLOWED_PATH_PREFIXES))) {
        throw new RestrictedImplementationError(400, "invalid_implementation_event", "Valid targetAreas required");
      }

      ioReads += 1;
      ioWrites += 1;
      const decision = await this.inbox.claim({
        inboxKey: idempotencyKey,
        consumerId: this.consumerId,
        leaseTtlMs: this.leaseTtlMs,
        now: this.now(),
      });
      if (decision.kind === "completed") {
        this.telemetry?.({ op: "consume", durationMs: Date.now() - startMs, ioReads, ioWrites, ok: true, errorCode: null });
        return { ...decision.outcome, deduplicated: true };
      }
      if (decision.kind === "in_flight") {
        throw new RestrictedImplementationError(409, "inbox_conflict", `Implementation '${idempotencyKey}' already in flight`);
      }
      claimId = decision.claimId;

      const wt = await this.worktree.createIsolatedWorktree({
        worktreeId: `${proposalId}-${requestId}`.replace(/[^A-Za-z0-9._-]/g, "_"),
        baseCommitSha: this.baseCommitSha,
        allowedTargetAreas: targetAreas,
      });
      worktreePath = wt.worktreePath;
      if (!worktreePath || worktreePath.includes("..")) {
        throw new RestrictedImplementationError(403, "unsafe_patch_path", "Unsafe isolated worktree path");
      }

      const generated = await this.worktree.generateImmutablePatch({ worktreePath, event });
      if (!generated.immutable || !generated.diff.trim()) {
        throw new RestrictedImplementationError(400, "invalid_implementation_event", "Immutable non-empty patch diff required");
      }
      const touchedPaths = assertTouchedPathsAllowed(generated.touchedPaths, targetAreas);
      const boundedTests = await this.worktree.runBoundedTests({
        worktreePath,
        maxDurationMs: BOUNDED_TEST_LIMITS.maxDurationMs,
        maxTestFiles: BOUNDED_TEST_LIMITS.maxTestFiles,
      });
      if (!boundedTests.passed) {
        throw new RestrictedImplementationError(422, "bounded_tests_failed", "Bounded verification tests failed");
      }

      const sha256 = createHash("sha256").update(generated.diff, "utf8").digest("hex");
      const patchArtifact: ImmutablePatchArtifact = {
        artifactId: generated.artifactId,
        sha256,
        bytes: Buffer.byteLength(generated.diff, "utf8"),
        touchedPaths,
        immutable: true,
      };
      const outcome: RestrictedImplementationOutcome = {
        status: "succeeded",
        proposalId,
        implementationRequestId: requestId,
        deduplicated: false,
        crashRecovered: decision.crashRecovered,
        deploymentAuthority: false,
        canDeploy: false,
        patchArtifact,
        auditEvidence: {
          proposalId,
          implementationRequestId: requestId,
          approvedBy,
          policyVersion,
          baseCommitSha: wt.baseCommitSha,
          patchSha256: sha256,
          touchedPaths,
          boundedTests,
          crashRecovered: decision.crashRecovered,
          deploymentAuthority: false,
          canDeploy: false,
          recordedAt: this.now().toISOString(),
        },
      };

      ioWrites += 1;
      await this.inbox.complete(claimId, outcome);
      this.telemetry?.({ op: "consume", durationMs: Date.now() - startMs, ioReads, ioWrites, ok: true, errorCode: null });
      return outcome;
    } catch (error) {
      const code = error instanceof RestrictedImplementationError ? error.code : "unexpected_error";
      if (claimId) {
        ioWrites += 1;
        await this.inbox.fail(claimId, code).catch(() => undefined);
      }
      this.telemetry?.({ op: "consume", durationMs: Date.now() - startMs, ioReads, ioWrites, ok: false, errorCode: code });
      throw error;
    } finally {
      if (worktreePath) {
        await this.worktree.cleanupWorktree(worktreePath).catch(() => undefined);
      }
    }
  }
}
