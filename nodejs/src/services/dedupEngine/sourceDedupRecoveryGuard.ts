import crypto from "node:crypto";
import { z } from "zod";

export type SourceDedupRecoveryErrorCode =
  | "MALFORMED_REQUEST"
  | "INVALID_TITLE"
  | "INVALID_URL"
  | "MISSING_CITATIONS"
  | "DUPLICATE_SOURCE_URL"
  | "UNVERIFIED_SOURCE_DOMAIN"
  | "UNVERIFIED_CITATION_DOMAIN"
  | "RECOVERY_EXHAUSTED"
  | "DOWNSTREAM_FAILURE"
  | "CIRCUIT_OPEN";

export type RecoveryStage =
  | "STORE_LOOKUP"
  | "STORE_COMMIT"
  | "STORE_ROLLBACK"
  | "OUTBOX_APPEND"
  | "QUARANTINE_RECORD";

export class TransientDownstreamError extends Error {
  readonly retryable = true as const;
  readonly stage: RecoveryStage;

  constructor(message: string, stage: RecoveryStage) {
    super(message);
    this.name = "TransientDownstreamError";
    this.stage = stage;
  }
}

export class SourceDedupRecoveryError extends Error {
  readonly code: SourceDedupRecoveryErrorCode;
  readonly cause?: unknown;

  constructor(code: SourceDedupRecoveryErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = "SourceDedupRecoveryError";
    this.code = code;
    this.cause = cause;
  }
}

export interface CanonicalizedEvSourceUrl {
  rawUrl: string;
  canonicalUrl: string;
  host: string;
  fingerprint: string;
}

export interface EvNewsSourceSubmissionInput {
  idempotencyKey: string;
  articleId: string;
  title: string;
  sourceUrl: string;
  citations: string[];
  actorRole: string;
}

export interface AdmittedSourceRecord {
  idempotencyKey: string;
  articleId: string;
  title: string;
  canonicalUrl: string;
  canonicalFingerprint: string;
  sourceHost: string;
  verifiedCitations: string[];
  actorRole: string;
  admittedAt: string;
  recoveryAttempts: number;
}

export interface QuarantinedSourceRecord {
  idempotencyKey: string;
  articleId: string;
  canonicalUrl: string;
  reasonCode: SourceDedupRecoveryErrorCode;
  reasonMessage: string;
  actorRole: string;
  quarantinedAt: string;
}

export interface SourceDedupAuditRecord {
  auditId: string;
  idempotencyKey: string;
  articleId: string;
  canonicalUrl: string;
  outcome: "ACCEPTED" | "QUARANTINED" | "RECOVERY_FAILED";
  reasonCode: SourceDedupRecoveryErrorCode | null;
  recoveryAttempts: number;
  actorRole: string;
  recordedAt: string;
}

export interface SourceDedupOutboxEvent {
  eventId: string;
  idempotencyKey: string;
  type: "den.news.source.dedup_recovered.v1" | "den.news.source.quarantined.v1";
  aggregateId: string;
  occurredAt: string;
  payload: Record<string, unknown>;
}

export interface SourceDedupRecoveryResult {
  status: "ADMITTED";
  idempotencyKey: string;
  articleId: string;
  canonicalUrl: string;
  canonicalFingerprint: string;
  verifiedCitationCount: number;
  recoveryAttempts: number;
  idempotentReplay: boolean;
  admittedAt: string;
}

export interface SourceDedupRecoveryStorePort {
  findIdempotentResult(idempotencyKey: string): Promise<AdmittedSourceRecord | null>;
  findAdmittedByCanonicalUrl(canonicalUrl: string): Promise<AdmittedSourceRecord | null>;
  commitAtomicAdmission(record: AdmittedSourceRecord, audit: SourceDedupAuditRecord): Promise<void>;
  rollbackAdmission(canonicalUrl: string, idempotencyKey: string, failureAudit: SourceDedupAuditRecord): Promise<void>;
  recordQuarantine(entry: QuarantinedSourceRecord, audit: SourceDedupAuditRecord): Promise<void>;
  recordRecoveryFailureAudit(audit: SourceDedupAuditRecord): Promise<void>;
  listAdmittedSources(): Promise<AdmittedSourceRecord[]>;
  listQuarantinedSources(): Promise<QuarantinedSourceRecord[]>;
  listAuditRecords(): Promise<SourceDedupAuditRecord[]>;
}

export interface SourceDedupRecoveryOutboxPort {
  appendEvent(event: SourceDedupOutboxEvent): Promise<void>;
}

export type CircuitStateName = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerSnapshot {
  state: CircuitStateName;
  consecutiveFailures: number;
  openedAtMs: number | null;
}

export interface SourceDedupRecoveryConfig {
  verifiedDomains: string[];
  allowHttp: boolean;
  maxRetryAttempts: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  circuitFailureThreshold: number;
  circuitCooldownMs: number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_VERIFIED_EV_NEWS_DOMAINS = [
  "electrek.co",
  "insideevs.com",
  "cleantechnica.com",
  "reuters.com",
  "bloomberg.com",
] as const;

const TRACKING_QUERY_PARAMS = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "ref",
  "ref_src",
  "igsh",
]);

const HTML_OR_SCRIPT_PATTERN = /<\s*\/?\s*[a-z][^>]*>|javascript:|on\w+\s*=/i;

const submissionSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(180),
  articleId: z.string().trim().min(1).max(180),
  title: z.string().trim().min(3).max(280),
  sourceUrl: z.string().trim().min(1).max(2048),
  citations: z.array(z.string().trim().min(1).max(2048)),
  actorRole: z.string().trim().min(1).max(80),
});

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]" || lower.endsWith(".local")) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (!ipv4Match) return false;
  const a = Number(ipv4Match[1]);
  const b = Number(ipv4Match[2]);
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

function isTrackingParam(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.startsWith("utm_") || TRACKING_QUERY_PARAMS.has(lower);
}

export function canonicalizeEvSourceUrl(
  rawUrl: string,
  options: { allowHttp?: boolean } = {},
): CanonicalizedEvSourceUrl {
  const trimmed = String(rawUrl || "").trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SourceDedupRecoveryError("INVALID_URL", `Malformed URL: ${trimmed}`);
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "https:" && !(options.allowHttp && protocol === "http:")) {
    throw new SourceDedupRecoveryError("INVALID_URL", `Disallowed URL protocol: ${protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new SourceDedupRecoveryError("INVALID_URL", "URL must not contain embedded credentials");
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || isPrivateOrLoopbackHost(host)) {
    throw new SourceDedupRecoveryError("INVALID_URL", `Disallowed URL host: ${host || "empty"}`);
  }

  const keptParams: Array<[string, string]> = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    if (!isTrackingParam(key)) {
      keptParams.push([key, value]);
    }
  }
  keptParams.sort((left, right) => {
    const keyOrder = left[0].localeCompare(right[0]);
    return keyOrder !== 0 ? keyOrder : left[1].localeCompare(right[1]);
  });

  let normalizedPath = parsed.pathname.replace(/\/{2,}/g, "/");
  if (normalizedPath.length > 1 && normalizedPath.endsWith("/")) {
    normalizedPath = normalizedPath.slice(0, -1);
  }

  const query = new URLSearchParams(keptParams).toString();
  const portPart = parsed.port ? `:${parsed.port}` : "";
  const canonicalUrl = `${protocol}//${host}${portPart}${normalizedPath}${query ? `?${query}` : ""}`;
  const fingerprint = crypto.createHash("sha256").update(canonicalUrl).digest("hex");

  return {
    rawUrl: trimmed,
    canonicalUrl,
    host,
    fingerprint,
  };
}

function isDomainVerified(host: string, verifiedDomains: Set<string>): boolean {
  const normalizedHost = host.toLowerCase();
  for (const domain of verifiedDomains) {
    if (normalizedHost === domain || normalizedHost.endsWith(`.${domain}`)) {
      return true;
    }
  }
  return false;
}

function clampInteger(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

export function loadSourceDedupRecoveryConfigFromEnv(
  envSource: Record<string, string | undefined> = process.env,
): SourceDedupRecoveryConfig {
  const rawDomains = String(envSource.DEN_DEDUP_RECOVERY_VERIFIED_DOMAINS || "").trim();
  const verifiedDomains = rawDomains
    ? rawDomains
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item.length > 0)
    : [...DEFAULT_VERIFIED_EV_NEWS_DOMAINS];

  const baseBackoffMs = clampInteger(envSource.DEN_DEDUP_RECOVERY_BASE_BACKOFF_MS, 50, 1, 60_000);
  const maxBackoffMs = Math.max(
    baseBackoffMs,
    clampInteger(envSource.DEN_DEDUP_RECOVERY_MAX_BACKOFF_MS, 1_000, 1, 300_000),
  );

  return {
    verifiedDomains,
    allowHttp: String(envSource.DEN_DEDUP_RECOVERY_ALLOW_HTTP || "false").trim().toLowerCase() === "true",
    maxRetryAttempts: clampInteger(envSource.DEN_DEDUP_RECOVERY_MAX_RETRIES, 3, 0, 10),
    baseBackoffMs,
    maxBackoffMs,
    circuitFailureThreshold: clampInteger(envSource.DEN_DEDUP_RECOVERY_CIRCUIT_FAILURE_THRESHOLD, 3, 1, 20),
    circuitCooldownMs: clampInteger(envSource.DEN_DEDUP_RECOVERY_CIRCUIT_COOLDOWN_MS, 30_000, 100, 600_000),
  };
}

function isRetryableError(err: unknown): err is TransientDownstreamError {
  return err instanceof TransientDownstreamError && err.retryable === true;
}

export class EvNewsSourceDedupRecoveryGuardService {
  private readonly verifiedDomains: Set<string>;
  private readonly allowHttp: boolean;
  private readonly maxRetryAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly circuitFailureThreshold: number;
  private readonly circuitCooldownMs: number;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;

  private circuitState: CircuitStateName = "CLOSED";
  private consecutiveFailures = 0;
  private circuitOpenedAtMs: number | null = null;

  constructor(
    private readonly store: SourceDedupRecoveryStorePort,
    private readonly outbox: SourceDedupRecoveryOutboxPort,
    config: Partial<SourceDedupRecoveryConfig> = {},
  ) {
    const defaults = loadSourceDedupRecoveryConfigFromEnv({});
    this.verifiedDomains = new Set(
      (config.verifiedDomains ?? defaults.verifiedDomains).map((domain) => domain.trim().toLowerCase()),
    );
    this.allowHttp = config.allowHttp ?? defaults.allowHttp;
    this.maxRetryAttempts = Math.max(0, Math.floor(config.maxRetryAttempts ?? defaults.maxRetryAttempts));
    this.baseBackoffMs = Math.max(1, Math.floor(config.baseBackoffMs ?? defaults.baseBackoffMs));
    this.maxBackoffMs = Math.max(this.baseBackoffMs, Math.floor(config.maxBackoffMs ?? defaults.maxBackoffMs));
    this.circuitFailureThreshold = Math.max(1, Math.floor(config.circuitFailureThreshold ?? defaults.circuitFailureThreshold));
    this.circuitCooldownMs = Math.max(100, Math.floor(config.circuitCooldownMs ?? defaults.circuitCooldownMs));
    this.now = config.now ?? (() => new Date());
    this.sleep = config.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  getCircuitState(): CircuitBreakerSnapshot {
    return {
      state: this.circuitState,
      consecutiveFailures: this.consecutiveFailures,
      openedAtMs: this.circuitOpenedAtMs,
    };
  }

  private assertCircuitAllowsExecution(): void {
    if (this.circuitState !== "OPEN") {
      return;
    }
    const nowMs = this.now().getTime();
    if (this.circuitOpenedAtMs !== null && nowMs - this.circuitOpenedAtMs >= this.circuitCooldownMs) {
      this.circuitState = "HALF_OPEN";
      return;
    }
    throw new SourceDedupRecoveryError(
      "CIRCUIT_OPEN",
      "Downstream recovery circuit breaker is open; refusing submission until cooldown elapses",
    );
  }

  private recordCircuitSuccess(): void {
    this.consecutiveFailures = 0;
    this.circuitState = "CLOSED";
    this.circuitOpenedAtMs = null;
  }

  private recordCircuitFailure(): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.circuitFailureThreshold || this.circuitState === "HALF_OPEN") {
      this.circuitState = "OPEN";
      this.circuitOpenedAtMs = this.now().getTime();
    }
  }

  private async executeWithRetry<T>(
    operation: () => Promise<T>,
  ): Promise<{ value: T; retriesUsed: number }> {
    let attempt = 0;
    while (true) {
      try {
        const value = await operation();
        return { value, retriesUsed: attempt };
      } catch (err) {
        if (!isRetryableError(err)) {
          throw new SourceDedupRecoveryError(
            "DOWNSTREAM_FAILURE",
            err instanceof Error ? err.message : "Non-retryable downstream error",
            err,
          );
        }
        if (attempt >= this.maxRetryAttempts) {
          throw new SourceDedupRecoveryError(
            "RECOVERY_EXHAUSTED",
            `Downstream recovery exhausted after ${attempt} retries: ${err.message}`,
            err,
          );
        }
        const delayMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attempt);
        attempt += 1;
        await this.sleep(delayMs);
      }
    }
  }

  private parseAndValidateInput(rawInput: unknown): {
    input: EvNewsSourceSubmissionInput;
    canonicalSource: CanonicalizedEvSourceUrl;
    canonicalCitations: CanonicalizedEvSourceUrl[];
  } {
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
      throw new SourceDedupRecoveryError("MALFORMED_REQUEST", "Submission payload must be a JSON object");
    }

    const parsed = submissionSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new SourceDedupRecoveryError("MALFORMED_REQUEST", "Submission payload failed schema validation");
    }

    const input = parsed.data;
    if (HTML_OR_SCRIPT_PATTERN.test(input.title)) {
      throw new SourceDedupRecoveryError("INVALID_TITLE", "Submission title contains forbidden markup or script content");
    }
    if (input.citations.length === 0) {
      throw new SourceDedupRecoveryError("MISSING_CITATIONS", "At least one verifiable citation URL is required");
    }

    const canonicalSource = canonicalizeEvSourceUrl(input.sourceUrl, { allowHttp: this.allowHttp });
    const canonicalCitations = input.citations.map((citationUrl) =>
      canonicalizeEvSourceUrl(citationUrl, { allowHttp: this.allowHttp }),
    );

    return { input, canonicalSource, canonicalCitations };
  }

  private async quarantineAndFail(args: {
    input: EvNewsSourceSubmissionInput;
    canonicalUrl: string;
    reasonCode: SourceDedupRecoveryErrorCode;
    reasonMessage: string;
    recoveryAttempts: number;
  }): Promise<never> {
    const timestamp = this.now().toISOString();
    const auditId = `aud_${crypto.randomUUID().slice(0, 12)}`;
    const entry: QuarantinedSourceRecord = {
      idempotencyKey: args.input.idempotencyKey,
      articleId: args.input.articleId,
      canonicalUrl: args.canonicalUrl,
      reasonCode: args.reasonCode,
      reasonMessage: args.reasonMessage,
      actorRole: args.input.actorRole,
      quarantinedAt: timestamp,
    };
    const audit: SourceDedupAuditRecord = {
      auditId,
      idempotencyKey: args.input.idempotencyKey,
      articleId: args.input.articleId,
      canonicalUrl: args.canonicalUrl,
      outcome: "QUARANTINED",
      reasonCode: args.reasonCode,
      recoveryAttempts: args.recoveryAttempts,
      actorRole: args.input.actorRole,
      recordedAt: timestamp,
    };

    await this.store.recordQuarantine(entry, audit);
    await this.outbox.appendEvent({
      eventId: `evt_${crypto.randomUUID().slice(0, 12)}`,
      idempotencyKey: `${args.input.idempotencyKey}:quarantine`,
      type: "den.news.source.quarantined.v1",
      aggregateId: args.input.articleId,
      occurredAt: timestamp,
      payload: {
        articleId: args.input.articleId,
        canonicalUrl: args.canonicalUrl,
        reasonCode: args.reasonCode,
        actorRole: args.input.actorRole,
      },
    });

    throw new SourceDedupRecoveryError(args.reasonCode, args.reasonMessage);
  }

  async processSubmissionWithRecovery(rawInput: unknown): Promise<SourceDedupRecoveryResult> {
    this.assertCircuitAllowsExecution();

    const { input, canonicalSource, canonicalCitations } = this.parseAndValidateInput(rawInput);
    let totalRecoveryAttempts = 0;

    // 1. Idempotent replay check
    const existingByKey = await this.executeWithRetry(() =>
      this.store.findIdempotentResult(input.idempotencyKey),
    );
    totalRecoveryAttempts += existingByKey.retriesUsed;
    if (existingByKey.value) {
      this.recordCircuitSuccess();
      return {
        status: "ADMITTED",
        idempotencyKey: existingByKey.value.idempotencyKey,
        articleId: existingByKey.value.articleId,
        canonicalUrl: existingByKey.value.canonicalUrl,
        canonicalFingerprint: existingByKey.value.canonicalFingerprint,
        verifiedCitationCount: existingByKey.value.verifiedCitations.length,
        recoveryAttempts: existingByKey.value.recoveryAttempts,
        idempotentReplay: true,
        admittedAt: existingByKey.value.admittedAt,
      };
    }

    // 2. Domain verification policy (source + citations)
    if (!isDomainVerified(canonicalSource.host, this.verifiedDomains)) {
      await this.quarantineAndFail({
        input,
        canonicalUrl: canonicalSource.canonicalUrl,
        reasonCode: "UNVERIFIED_SOURCE_DOMAIN",
        reasonMessage: `Source domain is not verified: ${canonicalSource.host}`,
        recoveryAttempts: totalRecoveryAttempts,
      });
    }

    for (const citation of canonicalCitations) {
      if (!isDomainVerified(citation.host, this.verifiedDomains)) {
        await this.quarantineAndFail({
          input,
          canonicalUrl: canonicalSource.canonicalUrl,
          reasonCode: "UNVERIFIED_CITATION_DOMAIN",
          reasonMessage: `Citation domain is not verified: ${citation.host}`,
          recoveryAttempts: totalRecoveryAttempts,
        });
      }
    }

    // 3. Canonical URL deduplication lookup with transient recovery
    let existingByUrl: AdmittedSourceRecord | null;
    try {
      const lookup = await this.executeWithRetry(() =>
        this.store.findAdmittedByCanonicalUrl(canonicalSource.canonicalUrl),
      );
      totalRecoveryAttempts += lookup.retriesUsed;
      existingByUrl = lookup.value;
    } catch (err) {
      this.recordCircuitFailure();
      throw err;
    }

    if (existingByUrl) {
      await this.quarantineAndFail({
        input,
        canonicalUrl: canonicalSource.canonicalUrl,
        reasonCode: "DUPLICATE_SOURCE_URL",
        reasonMessage: `Duplicate canonical source URL already admitted: ${canonicalSource.canonicalUrl}`,
        recoveryAttempts: totalRecoveryAttempts,
      });
    }

    // 4. Atomic store admission with transient recovery
    const admittedAt = this.now().toISOString();
    const record: AdmittedSourceRecord = {
      idempotencyKey: input.idempotencyKey,
      articleId: input.articleId,
      title: input.title,
      canonicalUrl: canonicalSource.canonicalUrl,
      canonicalFingerprint: canonicalSource.fingerprint,
      sourceHost: canonicalSource.host,
      verifiedCitations: canonicalCitations.map((c) => c.canonicalUrl),
      actorRole: input.actorRole,
      admittedAt,
      recoveryAttempts: totalRecoveryAttempts,
    };

    const makeAudit = (outcome: SourceDedupAuditRecord["outcome"], reasonCode: SourceDedupRecoveryErrorCode | null): SourceDedupAuditRecord => ({
      auditId: `aud_${crypto.randomUUID().slice(0, 12)}`,
      idempotencyKey: input.idempotencyKey,
      articleId: input.articleId,
      canonicalUrl: canonicalSource.canonicalUrl,
      outcome,
      reasonCode,
      recoveryAttempts: totalRecoveryAttempts,
      actorRole: input.actorRole,
      recordedAt: this.now().toISOString(),
    });

    try {
      const commit = await this.executeWithRetry(async () => {
        record.recoveryAttempts = totalRecoveryAttempts;
        await this.store.commitAtomicAdmission(record, makeAudit("ACCEPTED", null));
      });
      totalRecoveryAttempts += commit.retriesUsed;
      record.recoveryAttempts = totalRecoveryAttempts;
    } catch (err) {
      this.recordCircuitFailure();
      const code = err instanceof SourceDedupRecoveryError ? err.code : "DOWNSTREAM_FAILURE";
      await this.store.recordRecoveryFailureAudit(makeAudit("RECOVERY_FAILED", code));
      throw err;
    }

    // 5. Outbox event append with transient recovery & compensating rollback on failure
    try {
      const outboxResult = await this.executeWithRetry(() =>
        this.outbox.appendEvent({
          eventId: `evt_${crypto.randomUUID().slice(0, 12)}`,
          idempotencyKey: `${input.idempotencyKey}:admitted`,
          type: "den.news.source.dedup_recovered.v1",
          aggregateId: input.articleId,
          occurredAt: admittedAt,
          payload: {
            articleId: input.articleId,
            canonicalUrl: canonicalSource.canonicalUrl,
            canonicalFingerprint: canonicalSource.fingerprint,
            verifiedCitationCount: canonicalCitations.length,
            recoveryAttempts: totalRecoveryAttempts,
            actorRole: input.actorRole,
          },
        }),
      );
      totalRecoveryAttempts += outboxResult.retriesUsed;
      record.recoveryAttempts = totalRecoveryAttempts;
    } catch (err) {
      this.recordCircuitFailure();
      const code = err instanceof SourceDedupRecoveryError ? err.code : "DOWNSTREAM_FAILURE";
      await this.store.rollbackAdmission(
        canonicalSource.canonicalUrl,
        input.idempotencyKey,
        makeAudit("RECOVERY_FAILED", code),
      );
      throw err;
    }

    this.recordCircuitSuccess();
    return {
      status: "ADMITTED",
      idempotencyKey: input.idempotencyKey,
      articleId: input.articleId,
      canonicalUrl: canonicalSource.canonicalUrl,
      canonicalFingerprint: canonicalSource.fingerprint,
      verifiedCitationCount: canonicalCitations.length,
      recoveryAttempts: totalRecoveryAttempts,
      idempotentReplay: false,
      admittedAt,
    };
  }
}

export function createInMemorySourceDedupRecoveryPorts() {
  const admittedByUrl = new Map<string, AdmittedSourceRecord>();
  const admittedByIdempotencyKey = new Map<string, AdmittedSourceRecord>();
  const quarantined: QuarantinedSourceRecord[] = [];
  const audits: SourceDedupAuditRecord[] = [];
  const outbox: SourceDedupOutboxEvent[] = [];
  const outboxKeys = new Set<string>();

  let storeLookupFailuresRemaining = 0;
  let storeLookupFailureMessage = "ETIMEDOUT: store lookup failed";
  let storeCommitFailuresRemaining = 0;
  let storeCommitFailureMessage = "ECONNRESET: store commit failed";
  let permanentStoreCommitFailureMessage: string | null = null;
  let outboxFailuresRemaining = 0;
  let outboxFailureMessage = "OUTBOX_UNAVAILABLE: outbox append failed";

  const store: SourceDedupRecoveryStorePort = {
    async findIdempotentResult(idempotencyKey: string): Promise<AdmittedSourceRecord | null> {
      return admittedByIdempotencyKey.get(idempotencyKey) ?? null;
    },
    async findAdmittedByCanonicalUrl(canonicalUrl: string): Promise<AdmittedSourceRecord | null> {
      if (storeLookupFailuresRemaining > 0) {
        storeLookupFailuresRemaining -= 1;
        throw new TransientDownstreamError(storeLookupFailureMessage, "STORE_LOOKUP");
      }
      return admittedByUrl.get(canonicalUrl) ?? null;
    },
    async commitAtomicAdmission(record: AdmittedSourceRecord, audit: SourceDedupAuditRecord): Promise<void> {
      if (permanentStoreCommitFailureMessage) {
        const msg = permanentStoreCommitFailureMessage;
        permanentStoreCommitFailureMessage = null;
        throw new Error(msg);
      }
      if (storeCommitFailuresRemaining > 0) {
        storeCommitFailuresRemaining -= 1;
        throw new TransientDownstreamError(storeCommitFailureMessage, "STORE_COMMIT");
      }
      admittedByUrl.set(record.canonicalUrl, record);
      admittedByIdempotencyKey.set(record.idempotencyKey, record);
      audits.push(audit);
    },
    async rollbackAdmission(
      canonicalUrl: string,
      idempotencyKey: string,
      failureAudit: SourceDedupAuditRecord,
    ): Promise<void> {
      admittedByUrl.delete(canonicalUrl);
      admittedByIdempotencyKey.delete(idempotencyKey);
      audits.push(failureAudit);
    },
    async recordQuarantine(entry: QuarantinedSourceRecord, audit: SourceDedupAuditRecord): Promise<void> {
      quarantined.push(entry);
      audits.push(audit);
    },
    async recordRecoveryFailureAudit(audit: SourceDedupAuditRecord): Promise<void> {
      audits.push(audit);
    },
    async listAdmittedSources(): Promise<AdmittedSourceRecord[]> {
      return [...admittedByUrl.values()];
    },
    async listQuarantinedSources(): Promise<QuarantinedSourceRecord[]> {
      return [...quarantined];
    },
    async listAuditRecords(): Promise<SourceDedupAuditRecord[]> {
      return [...audits];
    },
  };

  const outboxPort: SourceDedupRecoveryOutboxPort = {
    async appendEvent(event: SourceDedupOutboxEvent): Promise<void> {
      if (outboxFailuresRemaining > 0) {
        outboxFailuresRemaining -= 1;
        throw new TransientDownstreamError(outboxFailureMessage, "OUTBOX_APPEND");
      }
      if (outboxKeys.has(event.idempotencyKey)) {
        return;
      }
      outboxKeys.add(event.idempotencyKey);
      outbox.push(event);
    },
  };

  return {
    store,
    outbox: outboxPort,
    outboxEvents: () => [...outbox],
    injectTransientStoreLookupFailures(count: number, message = "ETIMEDOUT: store lookup failed") {
      storeLookupFailuresRemaining = count;
      storeLookupFailureMessage = message;
    },
    injectTransientStoreCommitFailures(count: number, message = "ECONNRESET: store commit failed") {
      storeCommitFailuresRemaining = count;
      storeCommitFailureMessage = message;
    },
    injectPermanentStoreCommitFailure(message = "PERMANENT_STORE_ERROR") {
      permanentStoreCommitFailureMessage = message;
    },
    injectTransientOutboxFailures(count: number, message = "OUTBOX_UNAVAILABLE: outbox append failed") {
      outboxFailuresRemaining = count;
      outboxFailureMessage = message;
    },
    clearInjectedFailures() {
      storeLookupFailuresRemaining = 0;
      storeCommitFailuresRemaining = 0;
      permanentStoreCommitFailureMessage = null;
      outboxFailuresRemaining = 0;
    },
  };
}
