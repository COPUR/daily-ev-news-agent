import crypto from "node:crypto";

export const FRESHNESS_SLA_CONCURRENCY_DEFAULTS = {
  freshnessWindowHours: 24,
  maxFutureSkewMinutes: 15,
  leaseTtlMs: 30_000,
  maxInFlight: 4,
  maxRetries: 2,
  maxOutboxEvents: 512,
} as const;

const ALLOWED_ACTOR_ROLES = new Set([
  "owner",
  "ingestion-worker",
  "editorial-reviewer",
  "scheduler",
  "pipeline-operator",
]);

export type FreshnessConcurrencyErrorCode =
  | "INVALID_CONFIG"
  | "INVALID_ACTOR"
  | "EMPTY_DIGEST"
  | "MISSING_ARTICLE_ID"
  | "DUPLICATE_ARTICLE_ID"
  | "MISSING_TIMESTAMP"
  | "INVALID_TIMESTAMP"
  | "STALE_ARTICLE"
  | "FUTURE_TIMESTAMP"
  | "LEASE_CONFLICT"
  | "VERSION_CONFLICT"
  | "FENCING_TOKEN_STALE"
  | "CONCURRENCY_RETRIES_EXHAUSTED";

export class FeedFreshnessSlaConcurrencyError extends Error {
  constructor(
    public readonly code: FreshnessConcurrencyErrorCode,
    message: string,
    public readonly subjectId?: string,
  ) {
    super(message);
    this.name = "FeedFreshnessSlaConcurrencyError";
  }
}

export type FreshnessSlaConcurrencyConfig = {
  freshnessWindowHours: number;
  maxFutureSkewMinutes: number;
  leaseTtlMs: number;
  maxInFlight: number;
  maxRetries: number;
};

export type FreshnessSlaConcurrencyServiceOptions = Partial<FreshnessSlaConcurrencyConfig> & {
  now?: () => Date;
};

export type ConcurrentFreshnessArticleCandidate = {
  articleId: string;
  title: string;
  sourceUrl: string;
  publishedAt?: string | null;
};

export type ConcurrentFreshDigestRequest = {
  digestId: string;
  actorRole: string;
  workerId: string;
  correlationId?: string;
  expectedVersion?: number;
  fencingToken?: number;
  articles: ConcurrentFreshnessArticleCandidate[];
};

export type ConcurrentFreshDigestResult = {
  digestId: string;
  state: "SELECTED";
  selectedCount: number;
  selectedArticleIds: string[];
  version: number;
  fencingToken: number;
  evaluatedAt: string;
};

export type ConcurrentFreshDigestRecord = {
  digestId: string;
  state: "SELECTED";
  articleIds: string[];
  version: number;
  lastFencingToken: number;
  updatedByWorkerId: string;
  updatedByRole: string;
  createdAt: string;
  updatedAt: string;
};

export type DigestLeaseRecord = {
  digestId: string;
  workerId: string;
  actorRole: string;
  fencingToken: number;
  acquiredAt: string;
  expiresAt: string;
};

export type AcquireDigestLeaseRequest = {
  digestId: string;
  workerId: string;
  actorRole: string;
  correlationId?: string;
};

export type RenewDigestLeaseRequest = {
  digestId: string;
  workerId: string;
  fencingToken: number;
};

export type ReleaseDigestLeaseRequest = {
  digestId: string;
  workerId: string;
  fencingToken: number;
  correlationId?: string;
};

export type ConcurrentStaleSuppressionTelemetryRecord = {
  id: string;
  digestId: string;
  articleId: string;
  sourceUrl: string;
  publishedAt: string | null;
  ageMinutes: number | null;
  slaWindowMinutes: number;
  reason: FreshnessConcurrencyErrorCode;
  actorRole: string;
  workerId: string;
  correlationId: string;
  suppressedAt: string;
};

export type ConcurrentOutboxEvent = {
  id: string;
  type:
    | "den.news.freshness_sla.lease_acquired.v1"
    | "den.news.freshness_sla.lease_released.v1"
    | "den.news.freshness_sla.concurrent_selected.v1"
    | "den.news.article.stale_suppressed.v1"
    | "den.news.freshness_sla.concurrency_conflict.v1";
  source: string;
  subject: string;
  time: string;
  correlationId: string;
  fencingToken?: number;
  version?: number;
  data: Record<string, unknown>;
};

export type ConcurrentFilterFreshResult = {
  digestId: string;
  fresh: ConcurrentFreshnessArticleCandidate[];
  suppressed: ConcurrentStaleSuppressionTelemetryRecord[];
  version: number;
  fencingToken: number;
  evaluatedAt: string;
};

export type ConcurrentBatchOutcome =
  | {
      digestId: string;
      status: "fulfilled";
      result: ConcurrentFreshDigestResult;
    }
  | {
      digestId: string;
      status: "rejected";
      errorCode: FreshnessConcurrencyErrorCode | "UNKNOWN_ERROR";
      message: string;
    };

export type ConcurrentBatchEvaluationResult = {
  outcomes: ConcurrentBatchOutcome[];
  succeededCount: number;
  failedCount: number;
  peakInFlight: number;
};

export type UpdateDigestWithCasRetryRequest = {
  digestId: string;
  actorRole: string;
  workerId: string;
  correlationId?: string;
  buildArticles: (
    current: ConcurrentFreshDigestRecord | null,
  ) => Promise<ConcurrentFreshnessArticleCandidate[]> | ConcurrentFreshnessArticleCandidate[];
};

export interface FreshnessSlaConcurrencyOutboxPort {
  append(event: ConcurrentOutboxEvent): Promise<void>;
}

export interface FreshnessSlaConcurrencyStorePort {
  findDigestById(digestId: string): Promise<ConcurrentFreshDigestRecord | null>;
  saveDigestAndSelectedArticles(
    digest: ConcurrentFreshDigestRecord,
    articles: ConcurrentFreshnessArticleCandidate[],
  ): Promise<void>;
  listSelectedArticles(): Promise<ConcurrentFreshnessArticleCandidate[]>;
  appendSuppressionTelemetry(records: ConcurrentStaleSuppressionTelemetryRecord[]): Promise<void>;
  listSuppressionTelemetry(): Promise<ConcurrentStaleSuppressionTelemetryRecord[]>;
  getLease(digestId: string, nowMs?: number): Promise<DigestLeaseRecord | null>;
  acquireLease(params: {
    digestId: string;
    workerId: string;
    actorRole: string;
    nowMs: number;
    ttlMs: number;
  }): Promise<DigestLeaseRecord | null>;
  renewLease(params: {
    digestId: string;
    workerId: string;
    fencingToken: number;
    nowMs: number;
    ttlMs: number;
  }): Promise<DigestLeaseRecord | null>;
  releaseLease(params: {
    digestId: string;
    workerId: string;
    fencingToken: number;
  }): Promise<boolean>;
  getHighestIssuedFencingToken(): Promise<number>;
  runInTransaction<T>(fn: () => Promise<T>): Promise<T>;
}

function parseBoundedIntEnv(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new FeedFreshnessSlaConcurrencyError(
      "INVALID_CONFIG",
      `Environment variable ${key} must be an integer between ${min} and ${max}`,
      key,
    );
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new FeedFreshnessSlaConcurrencyError(
      "INVALID_CONFIG",
      `Environment variable ${key} must be between ${min} and ${max}`,
      key,
    );
  }
  return parsed;
}

export function resolveFreshnessSlaConcurrencyConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): FreshnessSlaConcurrencyConfig {
  return {
    freshnessWindowHours: parseBoundedIntEnv(
      env,
      "DEN_FEED_FRESHNESS_CONCURRENCY_SLA_HOURS",
      FRESHNESS_SLA_CONCURRENCY_DEFAULTS.freshnessWindowHours,
      1,
      168,
    ),
    maxFutureSkewMinutes: parseBoundedIntEnv(
      env,
      "DEN_FEED_FRESHNESS_CONCURRENCY_MAX_FUTURE_SKEW_MINUTES",
      FRESHNESS_SLA_CONCURRENCY_DEFAULTS.maxFutureSkewMinutes,
      0,
      120,
    ),
    leaseTtlMs: parseBoundedIntEnv(
      env,
      "DEN_FEED_FRESHNESS_CONCURRENCY_LEASE_TTL_MS",
      FRESHNESS_SLA_CONCURRENCY_DEFAULTS.leaseTtlMs,
      100,
      600_000,
    ),
    maxInFlight: parseBoundedIntEnv(
      env,
      "DEN_FEED_FRESHNESS_CONCURRENCY_MAX_IN_FLIGHT",
      FRESHNESS_SLA_CONCURRENCY_DEFAULTS.maxInFlight,
      1,
      64,
    ),
    maxRetries: parseBoundedIntEnv(
      env,
      "DEN_FEED_FRESHNESS_CONCURRENCY_MAX_RETRIES",
      FRESHNESS_SLA_CONCURRENCY_DEFAULTS.maxRetries,
      0,
      10,
    ),
  };
}

export class EvNewsFeedFreshnessSlaConcurrencyGuardService {
  private readonly freshnessWindowHours: number;
  private readonly maxFutureSkewMinutes: number;
  private readonly leaseTtlMs: number;
  private readonly maxInFlight: number;
  private readonly maxRetries: number;
  private readonly now: () => Date;

  constructor(
    private readonly store: FreshnessSlaConcurrencyStorePort,
    private readonly outbox: FreshnessSlaConcurrencyOutboxPort,
    options: FreshnessSlaConcurrencyServiceOptions = {},
  ) {
    this.freshnessWindowHours =
      options.freshnessWindowHours ?? FRESHNESS_SLA_CONCURRENCY_DEFAULTS.freshnessWindowHours;
    this.maxFutureSkewMinutes =
      options.maxFutureSkewMinutes ?? FRESHNESS_SLA_CONCURRENCY_DEFAULTS.maxFutureSkewMinutes;
    this.leaseTtlMs = options.leaseTtlMs ?? FRESHNESS_SLA_CONCURRENCY_DEFAULTS.leaseTtlMs;
    this.maxInFlight = options.maxInFlight ?? FRESHNESS_SLA_CONCURRENCY_DEFAULTS.maxInFlight;
    this.maxRetries = options.maxRetries ?? FRESHNESS_SLA_CONCURRENCY_DEFAULTS.maxRetries;
    this.now = options.now ?? (() => new Date());
  }

  private assertActorAndWorker(actorRole: string, workerId: string): { actorRole: string; workerId: string } {
    const normalizedRole = String(actorRole || "").trim();
    const normalizedWorker = String(workerId || "").trim();
    if (!ALLOWED_ACTOR_ROLES.has(normalizedRole) || !normalizedWorker) {
      throw new FeedFreshnessSlaConcurrencyError(
        "INVALID_ACTOR",
        `Actor role '${normalizedRole || "empty"}' or workerId '${normalizedWorker || "empty"}' is not permitted`,
      );
    }
    return { actorRole: normalizedRole, workerId: normalizedWorker };
  }

  private assertDigestId(digestId: string): string {
    const normalized = String(digestId || "").trim();
    if (!normalized) {
      throw new FeedFreshnessSlaConcurrencyError("EMPTY_DIGEST", "Digest ID is required");
    }
    return normalized;
  }

  private buildCorrelationId(correlationId?: string): string {
    const trimmed = String(correlationId || "").trim();
    return trimmed || `den-198-${crypto.randomUUID()}`;
  }

  private makeEvent(
    type: ConcurrentOutboxEvent["type"],
    subject: string,
    correlationId: string,
    nowIso: string,
    data: Record<string, unknown>,
    meta?: { fencingToken?: number; version?: number },
  ): ConcurrentOutboxEvent {
    return {
      id: crypto.randomUUID(),
      type,
      source: "den.news.freshness-sla-concurrency-guard",
      subject,
      time: nowIso,
      correlationId,
      fencingToken: meta?.fencingToken,
      version: meta?.version,
      data,
    };
  }

  async acquireDigestLease(request: AcquireDigestLeaseRequest): Promise<DigestLeaseRecord> {
    const digestId = this.assertDigestId(request.digestId);
    const { actorRole, workerId } = this.assertActorAndWorker(request.actorRole, request.workerId);
    const correlationId = this.buildCorrelationId(request.correlationId);
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();

    const lease = await this.store.acquireLease({
      digestId,
      workerId,
      actorRole,
      nowMs,
      ttlMs: this.leaseTtlMs,
    });

    if (!lease) {
      await this.outbox.append(
        this.makeEvent(
          "den.news.freshness_sla.concurrency_conflict.v1",
          digestId,
          correlationId,
          nowIso,
          { reason: "LEASE_CONFLICT", workerId, actorRole },
        ),
      );
      throw new FeedFreshnessSlaConcurrencyError(
        "LEASE_CONFLICT",
        `Digest '${digestId}' is currently leased by another active worker`,
        digestId,
      );
    }

    await this.outbox.append(
      this.makeEvent(
        "den.news.freshness_sla.lease_acquired.v1",
        digestId,
        correlationId,
        nowIso,
        { workerId, actorRole, expiresAt: lease.expiresAt },
        { fencingToken: lease.fencingToken },
      ),
    );
    return lease;
  }

  async renewDigestLease(request: RenewDigestLeaseRequest): Promise<DigestLeaseRecord> {
    const digestId = this.assertDigestId(request.digestId);
    const nowMs = this.now().getTime();
    const renewed = await this.store.renewLease({
      digestId,
      workerId: String(request.workerId || "").trim(),
      fencingToken: request.fencingToken,
      nowMs,
      ttlMs: this.leaseTtlMs,
    });

    if (!renewed) {
      throw new FeedFreshnessSlaConcurrencyError(
        "LEASE_CONFLICT",
        `Lease renewal rejected for digest '${digestId}' and worker '${request.workerId}'`,
        digestId,
      );
    }
    return renewed;
  }

  async releaseDigestLease(request: ReleaseDigestLeaseRequest): Promise<boolean> {
    const digestId = this.assertDigestId(request.digestId);
    const released = await this.store.releaseLease({
      digestId,
      workerId: String(request.workerId || "").trim(),
      fencingToken: request.fencingToken,
    });
    if (released) {
      await this.outbox.append(
        this.makeEvent(
          "den.news.freshness_sla.lease_released.v1",
          digestId,
          this.buildCorrelationId(request.correlationId),
          this.now().toISOString(),
          { workerId: request.workerId },
          { fencingToken: request.fencingToken },
        ),
      );
    }
    return released;
  }

  private classifyArticle(
    article: ConcurrentFreshnessArticleCandidate,
    seenIds: Set<string>,
    nowMs: number,
  ): { ok: true } | { ok: false; code: FreshnessConcurrencyErrorCode; message: string; ageMinutes: number | null } {
    const articleId = String(article.articleId || "").trim();
    if (!articleId) {
      return {
        ok: false,
        code: "MISSING_ARTICLE_ID",
        message: "Article is missing a non-empty articleId",
        ageMinutes: null,
      };
    }
    if (seenIds.has(articleId)) {
      return {
        ok: false,
        code: "DUPLICATE_ARTICLE_ID",
        message: `Duplicate articleId '${articleId}' within the same digest batch`,
        ageMinutes: null,
      };
    }
    seenIds.add(articleId);

    if (article.publishedAt === null || article.publishedAt === undefined || String(article.publishedAt).trim() === "") {
      return {
        ok: false,
        code: "MISSING_TIMESTAMP",
        message: `Article '${articleId}' is missing publishedAt timestamp`,
        ageMinutes: null,
      };
    }

    const publishedMs = Date.parse(article.publishedAt);
    if (!Number.isFinite(publishedMs)) {
      return {
        ok: false,
        code: "INVALID_TIMESTAMP",
        message: `Article '${articleId}' has invalid publishedAt timestamp '${article.publishedAt}'`,
        ageMinutes: null,
      };
    }

    const maxFutureSkewMs = this.maxFutureSkewMinutes * 60 * 1000;
    if (publishedMs - nowMs > maxFutureSkewMs) {
      return {
        ok: false,
        code: "FUTURE_TIMESTAMP",
        message: `Article '${articleId}' timestamp exceeds allowed future clock skew`,
        ageMinutes: Math.round((nowMs - publishedMs) / 60_000),
      };
    }

    const slaWindowMs = this.freshnessWindowHours * 60 * 60 * 1000;
    const ageMs = nowMs - publishedMs;
    const ageMinutes = Math.round(ageMs / 60_000);
    if (ageMs > slaWindowMs) {
      return {
        ok: false,
        code: "STALE_ARTICLE",
        message: `Article '${articleId}' exceeds freshness SLA window of ${this.freshnessWindowHours}h`,
        ageMinutes,
      };
    }

    return { ok: true };
  }

  private async resolveExecutionFence(params: {
    digestId: string;
    actorRole: string;
    workerId: string;
    correlationId: string;
    explicitFencingToken?: number;
    nowIso: string;
  }): Promise<{ fencingToken: number; acquiredInternalLease: boolean }> {
    const existing = await this.store.findDigestById(params.digestId);
    const activeLease = await this.store.getLease(params.digestId, Date.parse(params.nowIso));

    if (params.explicitFencingToken !== undefined) {
      const highestIssued = await this.store.getHighestIssuedFencingToken();
      const staleAgainstDigest = existing !== null && params.explicitFencingToken <= existing.lastFencingToken;
      const staleAgainstLease =
        activeLease !== null &&
        (activeLease.workerId !== params.workerId || params.explicitFencingToken < activeLease.fencingToken);
      const staleAgainstMonotonic = params.explicitFencingToken < highestIssued;

      if (staleAgainstDigest || staleAgainstLease || staleAgainstMonotonic) {
        await this.outbox.append(
          this.makeEvent(
            "den.news.freshness_sla.concurrency_conflict.v1",
            params.digestId,
            params.correlationId,
            params.nowIso,
            {
              reason: "FENCING_TOKEN_STALE",
              workerId: params.workerId,
              suppliedFencingToken: params.explicitFencingToken,
              lastDigestFencingToken: existing?.lastFencingToken ?? 0,
              highestIssuedFencingToken: highestIssued,
            },
            { fencingToken: params.explicitFencingToken, version: existing?.version ?? 0 },
          ),
        );
        throw new FeedFreshnessSlaConcurrencyError(
          "FENCING_TOKEN_STALE",
          `Supplied fencing token ${params.explicitFencingToken} is stale for digest '${params.digestId}'`,
          params.digestId,
        );
      }

      return { fencingToken: params.explicitFencingToken, acquiredInternalLease: false };
    }

    const lease = await this.acquireDigestLease({
      digestId: params.digestId,
      workerId: params.workerId,
      actorRole: params.actorRole,
      correlationId: params.correlationId,
    });
    return { fencingToken: lease.fencingToken, acquiredInternalLease: true };
  }

  private async assertExpectedVersion(params: {
    digestId: string;
    existing: ConcurrentFreshDigestRecord | null;
    expectedVersion?: number;
    workerId: string;
    fencingToken: number;
    correlationId: string;
    nowIso: string;
  }): Promise<void> {
    if (params.expectedVersion === undefined) {
      return;
    }
    const currentVersion = params.existing?.version ?? 0;
    if (params.expectedVersion !== currentVersion) {
      await this.outbox.append(
        this.makeEvent(
          "den.news.freshness_sla.concurrency_conflict.v1",
          params.digestId,
          params.correlationId,
          params.nowIso,
          {
            reason: "VERSION_CONFLICT",
            workerId: params.workerId,
            expectedVersion: params.expectedVersion,
            actualVersion: currentVersion,
          },
          { fencingToken: params.fencingToken, version: currentVersion },
        ),
      );
      throw new FeedFreshnessSlaConcurrencyError(
        "VERSION_CONFLICT",
        `Expected version ${params.expectedVersion} for digest '${params.digestId}', but current version is ${currentVersion}`,
        params.digestId,
      );
    }
  }

  async evaluateAndSelectFreshDigest(
    request: ConcurrentFreshDigestRequest,
  ): Promise<ConcurrentFreshDigestResult> {
    const digestId = this.assertDigestId(request.digestId);
    const { actorRole, workerId } = this.assertActorAndWorker(request.actorRole, request.workerId);
    if (!Array.isArray(request.articles) || request.articles.length === 0) {
      throw new FeedFreshnessSlaConcurrencyError(
        "EMPTY_DIGEST",
        `Digest '${digestId}' must contain at least one article`,
        digestId,
      );
    }

    const correlationId = this.buildCorrelationId(request.correlationId);
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const slaWindowMinutes = this.freshnessWindowHours * 60;

    const { fencingToken, acquiredInternalLease } = await this.resolveExecutionFence({
      digestId,
      actorRole,
      workerId,
      correlationId,
      explicitFencingToken: request.fencingToken,
      nowIso,
    });

    try {
      const existing = await this.store.findDigestById(digestId);
      await this.assertExpectedVersion({
        digestId,
        existing,
        expectedVersion: request.expectedVersion,
        workerId,
        fencingToken,
        correlationId,
        nowIso,
      });

      const seenIds = new Set<string>();
      const telemetry: ConcurrentStaleSuppressionTelemetryRecord[] = [];
      let firstFailure: { code: FreshnessConcurrencyErrorCode; message: string; articleId: string } | null = null;

      for (const article of request.articles) {
        const verdict = this.classifyArticle(article, seenIds, nowMs);
        if (!verdict.ok) {
          const articleId = String(article.articleId || "").trim();
          if (!firstFailure) {
            firstFailure = { code: verdict.code, message: verdict.message, articleId };
          }
          if (
            verdict.code === "STALE_ARTICLE" ||
            verdict.code === "MISSING_TIMESTAMP" ||
            verdict.code === "INVALID_TIMESTAMP" ||
            verdict.code === "FUTURE_TIMESTAMP"
          ) {
            telemetry.push({
              id: crypto.randomUUID(),
              digestId,
              articleId: articleId || "unknown",
              sourceUrl: article.sourceUrl,
              publishedAt: article.publishedAt ?? null,
              ageMinutes: verdict.ageMinutes,
              slaWindowMinutes,
              reason: verdict.code,
              actorRole,
              workerId,
              correlationId,
              suppressedAt: nowIso,
            });
          }
        }
      }

      if (firstFailure) {
        if (telemetry.length > 0) {
          await this.store.appendSuppressionTelemetry(telemetry);
          await this.outbox.append(
            this.makeEvent(
              "den.news.article.stale_suppressed.v1",
              digestId,
              correlationId,
              nowIso,
              {
                suppressedCount: telemetry.length,
                articleIds: telemetry.map((item) => item.articleId),
                reason: firstFailure.code,
                workerId,
                actorRole,
              },
              { fencingToken, version: existing?.version ?? 0 },
            ),
          );
        }
        throw new FeedFreshnessSlaConcurrencyError(
          firstFailure.code,
          firstFailure.message,
          firstFailure.articleId || digestId,
        );
      }

      const nextVersion = (existing?.version ?? 0) + 1;
      const digestRecord: ConcurrentFreshDigestRecord = {
        digestId,
        state: "SELECTED",
        articleIds: request.articles.map((article) => article.articleId.trim()),
        version: nextVersion,
        lastFencingToken: fencingToken,
        updatedByWorkerId: workerId,
        updatedByRole: actorRole,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };

      await this.store.runInTransaction(async () => {
        await this.store.saveDigestAndSelectedArticles(digestRecord, request.articles);
        await this.outbox.append(
          this.makeEvent(
            "den.news.freshness_sla.concurrent_selected.v1",
            digestId,
            correlationId,
            nowIso,
            {
              selectedCount: request.articles.length,
              articleIds: digestRecord.articleIds,
              workerId,
              actorRole,
            },
            { fencingToken, version: nextVersion },
          ),
        );
      });

      return {
        digestId,
        state: "SELECTED",
        selectedCount: request.articles.length,
        selectedArticleIds: digestRecord.articleIds,
        version: nextVersion,
        fencingToken,
        evaluatedAt: nowIso,
      };
    } finally {
      if (acquiredInternalLease) {
        await this.releaseDigestLease({
          digestId,
          workerId,
          fencingToken,
          correlationId,
        });
      }
    }
  }

  async filterFreshArticlesWithConcurrency(
    request: ConcurrentFreshDigestRequest,
  ): Promise<ConcurrentFilterFreshResult> {
    const digestId = this.assertDigestId(request.digestId);
    const { actorRole, workerId } = this.assertActorAndWorker(request.actorRole, request.workerId);
    const correlationId = this.buildCorrelationId(request.correlationId);
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const slaWindowMinutes = this.freshnessWindowHours * 60;

    const { fencingToken, acquiredInternalLease } = await this.resolveExecutionFence({
      digestId,
      actorRole,
      workerId,
      correlationId,
      explicitFencingToken: request.fencingToken,
      nowIso,
    });

    try {
      const existing = await this.store.findDigestById(digestId);
      await this.assertExpectedVersion({
        digestId,
        existing,
        expectedVersion: request.expectedVersion,
        workerId,
        fencingToken,
        correlationId,
        nowIso,
      });

      const seenIds = new Set<string>();
      const fresh: ConcurrentFreshnessArticleCandidate[] = [];
      const suppressed: ConcurrentStaleSuppressionTelemetryRecord[] = [];

      for (const article of request.articles) {
        const verdict = this.classifyArticle(article, seenIds, nowMs);
        if (verdict.ok) {
          fresh.push(article);
        } else {
          suppressed.push({
            id: crypto.randomUUID(),
            digestId,
            articleId: String(article.articleId || "").trim() || "unknown",
            sourceUrl: article.sourceUrl,
            publishedAt: article.publishedAt ?? null,
            ageMinutes: verdict.ageMinutes,
            slaWindowMinutes,
            reason: verdict.code,
            actorRole,
            workerId,
            correlationId,
            suppressedAt: nowIso,
          });
        }
      }

      const nextVersion = (existing?.version ?? 0) + 1;
      const digestRecord: ConcurrentFreshDigestRecord = {
        digestId,
        state: "SELECTED",
        articleIds: fresh.map((article) => article.articleId.trim()),
        version: nextVersion,
        lastFencingToken: fencingToken,
        updatedByWorkerId: workerId,
        updatedByRole: actorRole,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };

      await this.store.runInTransaction(async () => {
        if (suppressed.length > 0) {
          await this.store.appendSuppressionTelemetry(suppressed);
          await this.outbox.append(
            this.makeEvent(
              "den.news.article.stale_suppressed.v1",
              digestId,
              correlationId,
              nowIso,
              {
                suppressedCount: suppressed.length,
                articleIds: suppressed.map((item) => item.articleId),
                workerId,
                actorRole,
              },
              { fencingToken, version: nextVersion },
            ),
          );
        }
        await this.store.saveDigestAndSelectedArticles(digestRecord, fresh);
        await this.outbox.append(
          this.makeEvent(
            "den.news.freshness_sla.concurrent_selected.v1",
            digestId,
            correlationId,
            nowIso,
            {
              selectedCount: fresh.length,
              suppressedCount: suppressed.length,
              articleIds: digestRecord.articleIds,
              workerId,
              actorRole,
            },
            { fencingToken, version: nextVersion },
          ),
        );
      });

      return {
        digestId,
        fresh,
        suppressed,
        version: nextVersion,
        fencingToken,
        evaluatedAt: nowIso,
      };
    } finally {
      if (acquiredInternalLease) {
        await this.releaseDigestLease({
          digestId,
          workerId,
          fencingToken,
          correlationId,
        });
      }
    }
  }

  async updateDigestWithCasRetry(
    request: UpdateDigestWithCasRetryRequest,
  ): Promise<ConcurrentFreshDigestResult> {
    const digestId = this.assertDigestId(request.digestId);
    const { actorRole, workerId } = this.assertActorAndWorker(request.actorRole, request.workerId);

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const current = await this.store.findDigestById(digestId);
      const articles = await request.buildArticles(current);
      try {
        return await this.evaluateAndSelectFreshDigest({
          digestId,
          actorRole,
          workerId,
          correlationId: request.correlationId,
          expectedVersion: current?.version ?? 0,
          articles,
        });
      } catch (err) {
        if (err instanceof FeedFreshnessSlaConcurrencyError && err.code === "VERSION_CONFLICT") {
          if (attempt === this.maxRetries) {
            throw new FeedFreshnessSlaConcurrencyError(
              "CONCURRENCY_RETRIES_EXHAUSTED",
              `Exhausted ${this.maxRetries} CAS retries for digest '${digestId}'`,
              digestId,
            );
          }
          continue;
        }
        throw err;
      }
    }

    throw new FeedFreshnessSlaConcurrencyError(
      "CONCURRENCY_RETRIES_EXHAUSTED",
      `Exhausted CAS retries for digest '${digestId}'`,
      digestId,
    );
  }

  async evaluateBatchConcurrently(
    requests: ConcurrentFreshDigestRequest[],
  ): Promise<ConcurrentBatchEvaluationResult> {
    if (requests.length === 0) {
      return {
        outcomes: [],
        succeededCount: 0,
        failedCount: 0,
        peakInFlight: 0,
      };
    }

    const outcomes: ConcurrentBatchOutcome[] = new Array(requests.length);
    let nextIndex = 0;
    let inFlight = 0;
    let peakInFlight = 0;
    let succeededCount = 0;
    let failedCount = 0;

    const workerCount = Math.min(this.maxInFlight, requests.length);
    const runWorker = async () => {
      while (true) {
        const index = nextIndex;
        if (index >= requests.length) {
          return;
        }
        nextIndex += 1;
        const item = requests[index];

        inFlight += 1;
        if (inFlight > peakInFlight) {
          peakInFlight = inFlight;
        }

        try {
          const result = await this.evaluateAndSelectFreshDigest(item);
          outcomes[index] = {
            digestId: item.digestId,
            status: "fulfilled",
            result,
          };
          succeededCount += 1;
        } catch (err) {
          outcomes[index] = {
            digestId: item.digestId,
            status: "rejected",
            errorCode: err instanceof FeedFreshnessSlaConcurrencyError ? err.code : "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err),
          };
          failedCount += 1;
        } finally {
          inFlight -= 1;
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    return {
      outcomes,
      succeededCount,
      failedCount,
      peakInFlight,
    };
  }
}

export function createInMemoryFreshnessSlaConcurrencyPorts(options?: {
  maxOutboxEvents?: number;
  failOutboxOnTypes?: ConcurrentOutboxEvent["type"][];
}) {
  const maxOutboxEvents = options?.maxOutboxEvents ?? FRESHNESS_SLA_CONCURRENCY_DEFAULTS.maxOutboxEvents;
  const failOutboxTypes = new Set(options?.failOutboxOnTypes ?? []);

  let digests = new Map<string, ConcurrentFreshDigestRecord>();
  let selectedByDigest = new Map<string, ConcurrentFreshnessArticleCandidate[]>();
  let telemetry: ConcurrentStaleSuppressionTelemetryRecord[] = [];
  const leases = new Map<string, DigestLeaseRecord>();
  let outboxEvents: ConcurrentOutboxEvent[] = [];
  let fencingCounter = 0;

  const outbox: FreshnessSlaConcurrencyOutboxPort = {
    async append(event: ConcurrentOutboxEvent): Promise<void> {
      if (failOutboxTypes.has(event.type)) {
        throw new Error(`Simulated outbox failure for ${event.type}`);
      }
      outboxEvents.push({ ...event, data: { ...event.data } });
      if (outboxEvents.length > maxOutboxEvents) {
        outboxEvents = outboxEvents.slice(outboxEvents.length - maxOutboxEvents);
      }
    },
  };

  const store: FreshnessSlaConcurrencyStorePort = {
    async findDigestById(digestId: string): Promise<ConcurrentFreshDigestRecord | null> {
      const found = digests.get(digestId);
      return found ? { ...found, articleIds: [...found.articleIds] } : null;
    },

    async saveDigestAndSelectedArticles(
      digest: ConcurrentFreshDigestRecord,
      articles: ConcurrentFreshnessArticleCandidate[],
    ): Promise<void> {
      digests.set(digest.digestId, { ...digest, articleIds: [...digest.articleIds] });
      selectedByDigest.set(
        digest.digestId,
        articles.map((article) => ({ ...article })),
      );
    },

    async listSelectedArticles(): Promise<ConcurrentFreshnessArticleCandidate[]> {
      const all: ConcurrentFreshnessArticleCandidate[] = [];
      for (const batch of selectedByDigest.values()) {
        for (const article of batch) {
          all.push({ ...article });
        }
      }
      return all;
    },

    async appendSuppressionTelemetry(records: ConcurrentStaleSuppressionTelemetryRecord[]): Promise<void> {
      for (const record of records) {
        telemetry.push({ ...record });
      }
    },

    async listSuppressionTelemetry(): Promise<ConcurrentStaleSuppressionTelemetryRecord[]> {
      return telemetry.map((record) => ({ ...record }));
    },

    async getLease(digestId: string, nowMs?: number): Promise<DigestLeaseRecord | null> {
      const existing = leases.get(digestId);
      if (!existing) {
        return null;
      }
      if (nowMs !== undefined && Date.parse(existing.expiresAt) <= nowMs) {
        leases.delete(digestId);
        return null;
      }
      return { ...existing };
    },

    async acquireLease(params): Promise<DigestLeaseRecord | null> {
      const existing = leases.get(params.digestId);
      if (existing && Date.parse(existing.expiresAt) > params.nowMs) {
        return null;
      }
      fencingCounter += 1;
      const record: DigestLeaseRecord = {
        digestId: params.digestId,
        workerId: params.workerId,
        actorRole: params.actorRole,
        fencingToken: fencingCounter,
        acquiredAt: new Date(params.nowMs).toISOString(),
        expiresAt: new Date(params.nowMs + params.ttlMs).toISOString(),
      };
      leases.set(params.digestId, record);
      return { ...record };
    },

    async renewLease(params): Promise<DigestLeaseRecord | null> {
      const existing = leases.get(params.digestId);
      if (
        !existing ||
        Date.parse(existing.expiresAt) <= params.nowMs ||
        existing.workerId !== params.workerId ||
        existing.fencingToken !== params.fencingToken
      ) {
        return null;
      }
      const updated: DigestLeaseRecord = {
        ...existing,
        expiresAt: new Date(params.nowMs + params.ttlMs).toISOString(),
      };
      leases.set(params.digestId, updated);
      return { ...updated };
    },

    async releaseLease(params): Promise<boolean> {
      const existing = leases.get(params.digestId);
      if (!existing || existing.workerId !== params.workerId || existing.fencingToken !== params.fencingToken) {
        return false;
      }
      leases.delete(params.digestId);
      return true;
    },

    async getHighestIssuedFencingToken(): Promise<number> {
      return fencingCounter;
    },

    async runInTransaction<T>(fn: () => Promise<T>): Promise<T> {
      const digestsSnapshot = new Map(
        Array.from(digests.entries()).map(([k, v]) => [k, { ...v, articleIds: [...v.articleIds] }]),
      );
      const selectedSnapshot = new Map(
        Array.from(selectedByDigest.entries()).map(([k, v]) => [k, v.map((a) => ({ ...a }))]),
      );
      const telemetrySnapshot = telemetry.map((r) => ({ ...r }));
      const outboxSnapshot = outboxEvents.map((e) => ({ ...e, data: { ...e.data } }));

      try {
        return await fn();
      } catch (err) {
        digests = digestsSnapshot;
        selectedByDigest = selectedSnapshot;
        telemetry = telemetrySnapshot;
        outboxEvents = outboxSnapshot;
        throw err;
      }
    },
  };

  return {
    store,
    outbox,
    outboxEvents: () => outboxEvents.map((event) => ({ ...event, data: { ...event.data } })),
  };
}
