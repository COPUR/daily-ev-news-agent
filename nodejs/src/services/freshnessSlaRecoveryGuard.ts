import { createHash } from "node:crypto";
import { coercePublishedAt } from "./newsDatePolicy.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const UNSAFE_MARKUP_RE = /<\s*\/?\s*(?:script|iframe|object|embed|svg|img|style)\b|javascript:/i;

export type FreshnessDecisionReasonCode =
  | "FRESH_ADMITTED"
  | "STALE_ARTICLE"
  | "MISSING_TIMESTAMP"
  | "INVALID_TIMESTAMP"
  | "FUTURE_SKEW_EXCEEDED";

export type FreshnessCircuitState = "closed" | "open" | "half_open";

export type FreshnessSlaRecoveryErrorCode =
  | "INVALID_SLA_CONFIG"
  | "INVALID_REQUEST"
  | "PROTOTYPE_POLLUTION"
  | "INVALID_DIGEST_ID"
  | "INVALID_IDEMPOTENCY_KEY"
  | "INVALID_EVALUATED_AT"
  | "EMPTY_ARTICLES"
  | "MAX_ARTICLES_EXCEEDED"
  | "INVALID_ARTICLE_ID"
  | "INVALID_SOURCE_ID"
  | "INVALID_ARTICLE_TITLE"
  | "INVALID_ARTICLE_URL"
  | "IDEMPOTENCY_CONFLICT"
  | "CIRCUIT_OPEN"
  | "RECOVERY_EXHAUSTED"
  | "STORAGE_CONSTRAINT_VIOLATION"
  | "DOWNSTREAM_TRANSIENT_FAILURE";

export class FreshnessSlaRecoveryError extends Error {
  readonly code: FreshnessSlaRecoveryErrorCode;
  readonly statusCode: number;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: FreshnessSlaRecoveryErrorCode,
    statusCode: number,
    message: string,
    retryable = false,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "FreshnessSlaRecoveryError";
    this.code = code;
    this.statusCode = statusCode;
    this.retryable = retryable;
    this.details = details;
  }
}

export interface FreshnessSlaRecoveryConfig {
  readonly slaHours: number;
  readonly maxFutureSkewMinutes: number;
  readonly maxArticlesPerDigest: number;
  readonly maxRetries: number;
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
  readonly circuitFailureThreshold: number;
  readonly circuitCooldownMs: number;
}

export const DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG: Readonly<FreshnessSlaRecoveryConfig> = Object.freeze({
  slaHours: 24,
  maxFutureSkewMinutes: 15,
  maxArticlesPerDigest: 50,
  maxRetries: 3,
  retryBaseMs: 25,
  retryMaxMs: 250,
  circuitFailureThreshold: 3,
  circuitCooldownMs: 30_000,
});

export interface FreshnessCandidateArticle {
  articleId: string;
  sourceId: string;
  title: string;
  url: string;
  publishedAt: string | Date | null | undefined;
}

export interface FreshnessDigestRequest {
  digestId: string;
  idempotencyKey: string;
  evaluatedAt?: string;
  articles: FreshnessCandidateArticle[];
}

export interface FreshnessArticleDecision {
  articleId: string;
  sourceId: string;
  title: string;
  url: string;
  publishedAt: string | null;
  admitted: boolean;
  reasonCode: FreshnessDecisionReasonCode;
  ageMinutes: number | null;
}

export interface FreshnessRecoveryTelemetry {
  attempts: number;
  retryDelaysMs: number[];
  recoveredAfterTransientFailure: boolean;
  rollbackExecuted: boolean;
  circuitStateBefore: FreshnessCircuitState;
  circuitStateAfter: FreshnessCircuitState;
}

export interface FreshnessSlaRecoveryResult {
  digestId: string;
  idempotencyKey: string;
  evaluatedAt: string;
  slaHours: number;
  requestFingerprint: string;
  deduplicated: boolean;
  admittedArticles: FreshnessArticleDecision[];
  suppressedArticles: FreshnessArticleDecision[];
  recovery: FreshnessRecoveryTelemetry;
}

export interface FreshnessSuppressionAuditRecord {
  digestId: string;
  idempotencyKey: string;
  evaluatedAt: string;
  slaHours: number;
  requestFingerprint: string;
  admittedCount: number;
  suppressedCount: number;
  suppressedReasons: Array<{ articleId: string; sourceId: string; reasonCode: FreshnessDecisionReasonCode }>;
  result: FreshnessSlaRecoveryResult;
}

export interface FreshnessCircuitSnapshot {
  state: FreshnessCircuitState;
  consecutiveFailures: number;
  openedAtIso: string | null;
}

export interface FreshnessSuppressionAuditStorePort {
  findByIdempotencyKey(idempotencyKey: string): Promise<FreshnessSuppressionAuditRecord | null>;
  saveAuditRecord(record: FreshnessSuppressionAuditRecord): Promise<void>;
  rollback(digestId: string, idempotencyKey: string): Promise<void>;
}

export interface FreshnessSlaRecoveryGuardOptions {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

function parseBoundedIntConfig(
  source: Record<string, string | undefined>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = source[key];
  if (raw === undefined || String(raw).trim() === "") {
    return fallback;
  }
  const trimmed = String(raw).trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new FreshnessSlaRecoveryError(
      "INVALID_SLA_CONFIG",
      500,
      `${key} must be an integer between ${min} and ${max}.`,
      false,
      { key, value: trimmed },
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new FreshnessSlaRecoveryError(
      "INVALID_SLA_CONFIG",
      500,
      `${key} must be between ${min} and ${max}.`,
      false,
      { key, value: parsed },
    );
  }
  return parsed;
}

export function loadFreshnessSlaRecoveryConfig(
  source: Record<string, string | undefined> = process.env,
): FreshnessSlaRecoveryConfig {
  const slaHours = parseBoundedIntConfig(
    source,
    "DEN_FEED_FRESHNESS_RECOVERY_SLA_HOURS",
    DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG.slaHours,
    1,
    720,
  );
  const maxFutureSkewMinutes = parseBoundedIntConfig(
    source,
    "DEN_FEED_FRESHNESS_RECOVERY_MAX_FUTURE_SKEW_MINUTES",
    DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG.maxFutureSkewMinutes,
    0,
    1440,
  );
  const maxArticlesPerDigest = parseBoundedIntConfig(
    source,
    "DEN_FEED_FRESHNESS_RECOVERY_MAX_ARTICLES_PER_DIGEST",
    DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG.maxArticlesPerDigest,
    1,
    500,
  );
  const maxRetries = parseBoundedIntConfig(
    source,
    "DEN_FEED_FRESHNESS_RECOVERY_MAX_RETRIES",
    DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG.maxRetries,
    1,
    10,
  );
  const retryBaseMs = parseBoundedIntConfig(
    source,
    "DEN_FEED_FRESHNESS_RECOVERY_RETRY_BASE_MS",
    DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG.retryBaseMs,
    1,
    10_000,
  );
  const retryMaxMs = parseBoundedIntConfig(
    source,
    "DEN_FEED_FRESHNESS_RECOVERY_RETRY_MAX_MS",
    DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG.retryMaxMs,
    1,
    60_000,
  );
  if (retryMaxMs < retryBaseMs) {
    throw new FreshnessSlaRecoveryError(
      "INVALID_SLA_CONFIG",
      500,
      "DEN_FEED_FRESHNESS_RECOVERY_RETRY_MAX_MS must be >= DEN_FEED_FRESHNESS_RECOVERY_RETRY_BASE_MS.",
      false,
      { retryBaseMs, retryMaxMs },
    );
  }
  const circuitFailureThreshold = parseBoundedIntConfig(
    source,
    "DEN_FEED_FRESHNESS_RECOVERY_CIRCUIT_FAILURE_THRESHOLD",
    DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG.circuitFailureThreshold,
    1,
    20,
  );
  const circuitCooldownMs = parseBoundedIntConfig(
    source,
    "DEN_FEED_FRESHNESS_RECOVERY_CIRCUIT_COOLDOWN_MS",
    DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG.circuitCooldownMs,
    100,
    600_000,
  );
  return {
    slaHours,
    maxFutureSkewMinutes,
    maxArticlesPerDigest,
    maxRetries,
    retryBaseMs,
    retryMaxMs,
    circuitFailureThreshold,
    circuitCooldownMs,
  };
}

function hasForbiddenKeys(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object" || depth > 8) return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenKeys(item, depth + 1));
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeys((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

function assertSafeIdentifier(
  raw: unknown,
  code: FreshnessSlaRecoveryErrorCode,
  field: string,
  maxLen = 160,
): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length > maxLen || CONTROL_CHAR_RE.test(value) || FORBIDDEN_KEYS.has(value)) {
    throw new FreshnessSlaRecoveryError(code, 400, `${field} must be a valid non-empty identifier.`, false, {
      field,
    });
  }
  return value;
}

function assertSafeTitle(raw: unknown): string {
  const value = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  if (!value || value.length > 240 || CONTROL_CHAR_RE.test(value) || UNSAFE_MARKUP_RE.test(value)) {
    throw new FreshnessSlaRecoveryError(
      "INVALID_ARTICLE_TITLE",
      400,
      "Article title must be safe non-empty text <= 240 characters without active markup.",
      false,
    );
  }
  return value;
}

function assertSafeHttpUrl(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length > 2048 || CONTROL_CHAR_RE.test(value)) {
    throw new FreshnessSlaRecoveryError("INVALID_ARTICLE_URL", 400, "Article URL must be a valid http(s) URL.", false);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new FreshnessSlaRecoveryError("INVALID_ARTICLE_URL", 400, "Article URL must be parseable.", false);
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
    throw new FreshnessSlaRecoveryError(
      "INVALID_ARTICLE_URL",
      400,
      "Article URL must use http(s) without embedded credentials.",
      false,
    );
  }
  return parsed.toString();
}

function parseArticleTimestamp(
  raw: string | Date | null | undefined,
): { status: "ok"; date: Date } | { status: "missing" } | { status: "invalid" } {
  if (raw === null || raw === undefined) return { status: "missing" };
  if (raw instanceof Date) {
    const coerced = coercePublishedAt(raw);
    return coerced ? { status: "ok", date: coerced } : { status: "invalid" };
  }
  if (typeof raw !== "string") return { status: "invalid" };
  const trimmed = raw.trim();
  if (!trimmed) return { status: "missing" };
  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) return { status: "invalid" };
  return { status: "ok", date: new Date(parsedMs) };
}

function computeRequestFingerprint(input: {
  digestId: string;
  evaluatedAt: string;
  slaHours: number;
  maxFutureSkewMinutes: number;
  articles: Array<{ articleId: string; sourceId: string; title: string; url: string; publishedAtRaw: string | null }>;
}): string {
  return createHash("sha256").update(JSON.stringify(input), "utf8").digest("hex");
}

function isRetryableFailure(error: unknown): boolean {
  if (error instanceof FreshnessSlaRecoveryError) {
    return error.retryable;
  }
  return true;
}

/** Deterministic in-memory audit store with fault injection and rollback tracking for unit/BDD verification. */
export class InMemoryFreshnessSuppressionAuditStore implements FreshnessSuppressionAuditStorePort {
  private readonly records = new Map<string, FreshnessSuppressionAuditRecord>();
  private remainingTransientFailures = 0;
  private rollbackCount = 0;

  injectTransientFailures(count: number): void {
    this.remainingTransientFailures = Math.max(0, Math.floor(count));
  }

  clearInjectedFailures(): void {
    this.remainingTransientFailures = 0;
  }

  getRollbackCount(): number {
    return this.rollbackCount;
  }

  listAuditRecords(): FreshnessSuppressionAuditRecord[] {
    return [...this.records.values()].map((record) => structuredClone(record));
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<FreshnessSuppressionAuditRecord | null> {
    const found = this.records.get(idempotencyKey);
    return found ? structuredClone(found) : null;
  }

  async saveAuditRecord(record: FreshnessSuppressionAuditRecord): Promise<void> {
    if (this.remainingTransientFailures > 0) {
      this.remainingTransientFailures -= 1;
      throw new FreshnessSlaRecoveryError(
        "DOWNSTREAM_TRANSIENT_FAILURE",
        503,
        "Transient downstream suppression audit store outage.",
        true,
      );
    }
    this.records.set(record.idempotencyKey, structuredClone(record));
  }

  async rollback(_digestId: string, idempotencyKey: string): Promise<void> {
    this.records.delete(idempotencyKey);
    this.rollbackCount += 1;
  }
}

export class FreshnessSlaRecoveryGuard {
  private readonly config: FreshnessSlaRecoveryConfig;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private circuitState: FreshnessCircuitState = "closed";
  private consecutiveFailures = 0;
  private circuitOpenedAtMs: number | null = null;

  constructor(
    private readonly store: FreshnessSuppressionAuditStorePort,
    config: FreshnessSlaRecoveryConfig = DEFAULT_FRESHNESS_SLA_RECOVERY_CONFIG,
    options: FreshnessSlaRecoveryGuardOptions = {},
  ) {
    this.config = Object.freeze({ ...config });
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  getCircuitSnapshot(): FreshnessCircuitSnapshot {
    return {
      state: this.circuitState,
      consecutiveFailures: this.consecutiveFailures,
      openedAtIso: this.circuitOpenedAtMs === null ? null : new Date(this.circuitOpenedAtMs).toISOString(),
    };
  }

  async evaluateAndPersist(request: FreshnessDigestRequest): Promise<FreshnessSlaRecoveryResult> {
    const validated = this.validateRequest(request);
    const evaluatedAtMs = Date.parse(validated.evaluatedAt);
    const slaMs = this.config.slaHours * 3_600_000;
    const maxFutureSkewMs = this.config.maxFutureSkewMinutes * 60_000;

    const admittedArticles: FreshnessArticleDecision[] = [];
    const suppressedArticles: FreshnessArticleDecision[] = [];

    for (const article of validated.articles) {
      const parsedTs = parseArticleTimestamp(article.publishedAt);
      if (parsedTs.status === "missing") {
        suppressedArticles.push({
          articleId: article.articleId,
          sourceId: article.sourceId,
          title: article.title,
          url: article.url,
          publishedAt: null,
          admitted: false,
          reasonCode: "MISSING_TIMESTAMP",
          ageMinutes: null,
        });
        continue;
      }
      if (parsedTs.status === "invalid") {
        suppressedArticles.push({
          articleId: article.articleId,
          sourceId: article.sourceId,
          title: article.title,
          url: article.url,
          publishedAt: null,
          admitted: false,
          reasonCode: "INVALID_TIMESTAMP",
          ageMinutes: null,
        });
        continue;
      }

      const publishedMs = parsedTs.date.getTime();
      const publishedIso = parsedTs.date.toISOString();
      const deltaMs = evaluatedAtMs - publishedMs;
      if (publishedMs > evaluatedAtMs + maxFutureSkewMs) {
        suppressedArticles.push({
          articleId: article.articleId,
          sourceId: article.sourceId,
          title: article.title,
          url: article.url,
          publishedAt: publishedIso,
          admitted: false,
          reasonCode: "FUTURE_SKEW_EXCEEDED",
          ageMinutes: Math.round(deltaMs / 60_000),
        });
        continue;
      }

      if (deltaMs > slaMs) {
        suppressedArticles.push({
          articleId: article.articleId,
          sourceId: article.sourceId,
          title: article.title,
          url: article.url,
          publishedAt: publishedIso,
          admitted: false,
          reasonCode: "STALE_ARTICLE",
          ageMinutes: Math.round(deltaMs / 60_000),
        });
        continue;
      }

      admittedArticles.push({
        articleId: article.articleId,
        sourceId: article.sourceId,
        title: article.title,
        url: article.url,
        publishedAt: publishedIso,
        admitted: true,
        reasonCode: "FRESH_ADMITTED",
        ageMinutes: Math.max(0, Math.round(deltaMs / 60_000)),
      });
    }

    const requestFingerprint = computeRequestFingerprint({
      digestId: validated.digestId,
      evaluatedAt: validated.evaluatedAt,
      slaHours: this.config.slaHours,
      maxFutureSkewMinutes: this.config.maxFutureSkewMinutes,
      articles: validated.articles.map((item) => ({
        articleId: item.articleId,
        sourceId: item.sourceId,
        title: item.title,
        url: item.url,
        publishedAtRaw:
          item.publishedAt instanceof Date
            ? item.publishedAt.toISOString()
            : item.publishedAt == null
              ? null
              : String(item.publishedAt),
      })),
    });

    const existing = await this.store.findByIdempotencyKey(validated.idempotencyKey);
    if (existing) {
      if (existing.requestFingerprint !== requestFingerprint) {
        throw new FreshnessSlaRecoveryError(
          "IDEMPOTENCY_CONFLICT",
          409,
          `Idempotency key "${validated.idempotencyKey}" already recorded for a different digest payload.`,
          false,
          { idempotencyKey: validated.idempotencyKey },
        );
      }
      return {
        ...structuredClone(existing.result),
        deduplicated: true,
      };
    }

    const circuitStateBefore = this.prepareCircuitForAttempt();
    const retryDelaysMs: number[] = [];
    let rollbackExecuted = false;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= this.config.maxRetries; attempt += 1) {
      const recovery: FreshnessRecoveryTelemetry = {
        attempts: attempt,
        retryDelaysMs: [...retryDelaysMs],
        recoveredAfterTransientFailure: attempt > 1,
        rollbackExecuted,
        circuitStateBefore,
        circuitStateAfter: "closed",
      };
      const result: FreshnessSlaRecoveryResult = {
        digestId: validated.digestId,
        idempotencyKey: validated.idempotencyKey,
        evaluatedAt: validated.evaluatedAt,
        slaHours: this.config.slaHours,
        requestFingerprint,
        deduplicated: false,
        admittedArticles,
        suppressedArticles,
        recovery,
      };
      const auditRecord: FreshnessSuppressionAuditRecord = {
        digestId: validated.digestId,
        idempotencyKey: validated.idempotencyKey,
        evaluatedAt: validated.evaluatedAt,
        slaHours: this.config.slaHours,
        requestFingerprint,
        admittedCount: admittedArticles.length,
        suppressedCount: suppressedArticles.length,
        suppressedReasons: suppressedArticles.map((item) => ({
          articleId: item.articleId,
          sourceId: item.sourceId,
          reasonCode: item.reasonCode,
        })),
        result,
      };

      try {
        await this.store.saveAuditRecord(auditRecord);
        this.recordCircuitSuccess();
        return result;
      } catch (error) {
        lastError = error;
        await this.store.rollback(validated.digestId, validated.idempotencyKey);
        rollbackExecuted = true;

        if (!isRetryableFailure(error)) {
          throw error;
        }
        if (attempt < this.config.maxRetries) {
          const delayMs = Math.min(this.config.retryMaxMs, this.config.retryBaseMs * 2 ** (attempt - 1));
          retryDelaysMs.push(delayMs);
          await this.sleep(delayMs);
        }
      }
    }

    this.recordCircuitFailure();
    throw new FreshnessSlaRecoveryError(
      "RECOVERY_EXHAUSTED",
      503,
      `Freshness suppression audit persistence failed after ${this.config.maxRetries} attempts: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
      true,
      {
        digestId: validated.digestId,
        attempts: this.config.maxRetries,
        circuitState: this.circuitState,
      },
    );
  }

  private prepareCircuitForAttempt(): FreshnessCircuitState {
    if (this.circuitState !== "open") {
      return this.circuitState;
    }
    const nowMs = this.now().getTime();
    if (this.circuitOpenedAtMs !== null && nowMs - this.circuitOpenedAtMs >= this.config.circuitCooldownMs) {
      this.circuitState = "half_open";
      return "half_open";
    }
    throw new FreshnessSlaRecoveryError(
      "CIRCUIT_OPEN",
      503,
      "Freshness SLA suppression recovery circuit breaker is open; retry after cooldown.",
      true,
      {
        consecutiveFailures: this.consecutiveFailures,
        cooldownMs: this.config.circuitCooldownMs,
      },
    );
  }

  private recordCircuitSuccess(): void {
    this.circuitState = "closed";
    this.consecutiveFailures = 0;
    this.circuitOpenedAtMs = null;
  }

  private recordCircuitFailure(): void {
    if (this.circuitState === "half_open") {
      this.circuitState = "open";
      this.circuitOpenedAtMs = this.now().getTime();
      this.consecutiveFailures += 1;
      return;
    }
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.config.circuitFailureThreshold) {
      this.circuitState = "open";
      this.circuitOpenedAtMs = this.now().getTime();
    }
  }

  private validateRequest(request: FreshnessDigestRequest): {
    digestId: string;
    idempotencyKey: string;
    evaluatedAt: string;
    articles: Array<{
      articleId: string;
      sourceId: string;
      title: string;
      url: string;
      publishedAt: string | Date | null | undefined;
    }>;
  } {
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new FreshnessSlaRecoveryError("INVALID_REQUEST", 400, "Freshness digest request must be an object.", false);
    }
    if (hasForbiddenKeys(request)) {
      throw new FreshnessSlaRecoveryError(
        "PROTOTYPE_POLLUTION",
        400,
        "Freshness digest request contains forbidden prototype-pollution keys.",
        false,
      );
    }

    const digestId = assertSafeIdentifier(request.digestId, "INVALID_DIGEST_ID", "digestId");
    const idempotencyKey = assertSafeIdentifier(
      request.idempotencyKey,
      "INVALID_IDEMPOTENCY_KEY",
      "idempotencyKey",
      200,
    );

    let evaluatedAt: string;
    if (request.evaluatedAt === undefined) {
      evaluatedAt = this.now().toISOString();
    } else {
      const parsedMs = Date.parse(String(request.evaluatedAt).trim());
      if (Number.isNaN(parsedMs)) {
        throw new FreshnessSlaRecoveryError(
          "INVALID_EVALUATED_AT",
          400,
          "evaluatedAt must be a valid ISO-8601 timestamp.",
          false,
        );
      }
      evaluatedAt = new Date(parsedMs).toISOString();
    }

    if (!Array.isArray(request.articles) || request.articles.length === 0) {
      throw new FreshnessSlaRecoveryError("EMPTY_ARTICLES", 400, "articles must be a non-empty array.", false);
    }
    if (request.articles.length > this.config.maxArticlesPerDigest) {
      throw new FreshnessSlaRecoveryError(
        "MAX_ARTICLES_EXCEEDED",
        400,
        `articles length exceeds configured maximum (${this.config.maxArticlesPerDigest}).`,
        false,
      );
    }

    const articles = request.articles.map((rawArticle) => {
      if (!rawArticle || typeof rawArticle !== "object" || Array.isArray(rawArticle)) {
        throw new FreshnessSlaRecoveryError("INVALID_REQUEST", 400, "Each article entry must be an object.", false);
      }
      return {
        articleId: assertSafeIdentifier(rawArticle.articleId, "INVALID_ARTICLE_ID", "articleId"),
        sourceId: assertSafeIdentifier(rawArticle.sourceId, "INVALID_SOURCE_ID", "sourceId"),
        title: assertSafeTitle(rawArticle.title),
        url: assertSafeHttpUrl(rawArticle.url),
        publishedAt: rawArticle.publishedAt,
      };
    });

    return { digestId, idempotencyKey, evaluatedAt, articles };
  }
}
