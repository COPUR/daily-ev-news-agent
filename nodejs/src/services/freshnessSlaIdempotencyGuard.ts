import crypto from "node:crypto";

export const FRESHNESS_SLA_IDEMPOTENCY_DEFAULTS = {
  freshnessWindowHours: 24,
  maxFutureSkewMinutes: 15,
  idempotencyTtlSeconds: 86_400,
  maxOutboxEvents: 512,
} as const;

export type FeedFreshnessIdempotencyErrorCode =
  | "MISSING_IDEMPOTENCY_KEY"
  | "IDEMPOTENCY_KEY_CONFLICT"
  | "EMPTY_DIGEST"
  | "MISSING_ARTICLE_ID"
  | "MISSING_TIMESTAMP"
  | "INVALID_TIMESTAMP"
  | "STALE_ARTICLE"
  | "FUTURE_TIMESTAMP";

export class FeedFreshnessSlaIdempotencyError extends Error {
  constructor(
    public readonly code: FeedFreshnessIdempotencyErrorCode,
    message: string,
    public readonly articleId?: string,
  ) {
    super(message);
    this.name = "FeedFreshnessSlaIdempotencyError";
  }
}

export type IdempotentFreshnessArticleCandidate = {
  articleId: string;
  title: string;
  sourceUrl: string;
  publishedAt?: string | null;
};

export type IdempotentFreshDigestRequest = {
  idempotencyKey: string;
  digestId: string;
  articles: IdempotentFreshnessArticleCandidate[];
};

export type IdempotentFreshDigestResult = {
  idempotencyKey: string;
  digestId: string;
  payloadHash: string;
  selectedCount: number;
  selectedArticleIds: string[];
  evaluatedAt: string;
  replayed: boolean;
};

export type IdempotentFilterFreshResult = {
  idempotencyKey: string;
  digestId: string;
  payloadHash: string;
  fresh: IdempotentFreshnessArticleCandidate[];
  suppressed: IdempotentStaleSuppressionTelemetryRecord[];
  replayed: boolean;
};

export type StoredFreshnessIdempotencyRecord = {
  idempotencyKey: string;
  kind: "select" | "filter";
  payloadHash: string;
  selectResult?: Omit<IdempotentFreshDigestResult, "replayed">;
  filterResult?: Omit<IdempotentFilterFreshResult, "replayed">;
  createdAt: string;
  expiresAt: string;
};

export type IdempotentStaleSuppressionTelemetryRecord = {
  id: string;
  idempotencyKey: string;
  digestId: string;
  articleId: string;
  sourceUrl: string;
  publishedAt: string | null;
  ageMinutes: number | null;
  slaWindowMinutes: number;
  reason: FeedFreshnessIdempotencyErrorCode;
  suppressedAt: string;
};

export type IdempotentFreshnessAuditRecord = {
  id: string;
  idempotencyKey: string;
  digestId: string;
  outcome: "SELECTED" | "REPLAYED" | "REJECTED";
  articleCount: number;
  reason?: FeedFreshnessIdempotencyErrorCode;
  recordedAt: string;
};

export type FreshnessSlaIdempotencyOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/freshness-sla-idempotency-guard";
  type: "den.news.freshness_sla.verified.v1" | "den.news.article.stale_suppressed.v1";
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};

export interface FreshnessSlaIdempotencyStorePort {
  getIdempotencyRecord(idempotencyKey: string): Promise<StoredFreshnessIdempotencyRecord | null>;
  saveIdempotencyRecord(record: StoredFreshnessIdempotencyRecord): Promise<void>;
  deleteIdempotencyRecord(idempotencyKey: string): Promise<void>;
  commitSelectedArticles(articles: IdempotentFreshnessArticleCandidate[]): Promise<void>;
  listSelectedArticles(): Promise<IdempotentFreshnessArticleCandidate[]>;
  saveSuppressionTelemetry(record: IdempotentStaleSuppressionTelemetryRecord): Promise<void>;
  listSuppressionTelemetry(): Promise<IdempotentStaleSuppressionTelemetryRecord[]>;
  saveAuditRecord(record: IdempotentFreshnessAuditRecord): Promise<void>;
  listAuditRecords(): Promise<IdempotentFreshnessAuditRecord[]>;
}

export interface FreshnessSlaIdempotencyOutboxPort {
  append(event: FreshnessSlaIdempotencyOutboxEvent): Promise<void>;
}

function normalizeIdempotencyKey(key: string): string {
  return String(key || "").trim().toLowerCase();
}

function parseEnvNumber(raw: string | undefined): number {
  if (typeof raw !== "string") return Number.NaN;
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  return Number(trimmed);
}

export function parseFreshnessSlaIdempotencyConfig(
  overrides: {
    freshnessWindowHours?: number;
    maxFutureSkewMinutes?: number;
    idempotencyTtlSeconds?: number;
  } = {},
  envSource: Record<string, string | undefined> = process.env,
): {
  freshnessWindowHours: number;
  maxFutureSkewMinutes: number;
  idempotencyTtlSeconds: number;
} {
  const envHours = parseEnvNumber(envSource.DEN_FEED_FRESHNESS_SLA_HOURS);
  const freshnessWindowHours =
    typeof overrides.freshnessWindowHours === "number" &&
    Number.isFinite(overrides.freshnessWindowHours) &&
    overrides.freshnessWindowHours > 0
      ? overrides.freshnessWindowHours
      : Number.isFinite(envHours) && envHours > 0
        ? envHours
        : FRESHNESS_SLA_IDEMPOTENCY_DEFAULTS.freshnessWindowHours;

  const envSkew = parseEnvNumber(envSource.DEN_FEED_MAX_FUTURE_SKEW_MINUTES);
  const maxFutureSkewMinutes =
    typeof overrides.maxFutureSkewMinutes === "number" &&
    Number.isFinite(overrides.maxFutureSkewMinutes) &&
    overrides.maxFutureSkewMinutes >= 0
      ? overrides.maxFutureSkewMinutes
      : Number.isFinite(envSkew) && envSkew >= 0
        ? envSkew
        : FRESHNESS_SLA_IDEMPOTENCY_DEFAULTS.maxFutureSkewMinutes;

  const envTtl = parseEnvNumber(envSource.DEN_FEED_FRESHNESS_IDEMPOTENCY_TTL_SECONDS);
  const idempotencyTtlSeconds =
    typeof overrides.idempotencyTtlSeconds === "number" &&
    Number.isFinite(overrides.idempotencyTtlSeconds) &&
    overrides.idempotencyTtlSeconds >= 1
      ? Math.floor(overrides.idempotencyTtlSeconds)
      : Number.isFinite(envTtl) && envTtl >= 1
        ? Math.floor(envTtl)
        : FRESHNESS_SLA_IDEMPOTENCY_DEFAULTS.idempotencyTtlSeconds;

  return { freshnessWindowHours, maxFutureSkewMinutes, idempotencyTtlSeconds };
}

export function computeFreshnessDigestPayloadHash(
  digestId: string,
  articles: IdempotentFreshnessArticleCandidate[],
): string {
  const canonical = articles.map((a) => ({
    articleId: String(a.articleId || "").trim(),
    sourceUrl: String(a.sourceUrl || "").trim(),
    publishedAt: typeof a.publishedAt === "string" ? a.publishedAt.trim() : null,
  }));
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ digestId: digestId.trim(), articles: canonical }))
    .digest("hex");
}

export function createInMemoryFreshnessSlaIdempotencyPorts() {
  const idempotencyRecords = new Map<string, StoredFreshnessIdempotencyRecord>();
  const selected: IdempotentFreshnessArticleCandidate[] = [];
  const telemetry: IdempotentStaleSuppressionTelemetryRecord[] = [];
  const audits: IdempotentFreshnessAuditRecord[] = [];
  const events: FreshnessSlaIdempotencyOutboxEvent[] = [];

  const store: FreshnessSlaIdempotencyStorePort = {
    async getIdempotencyRecord(idempotencyKey) {
      const found = idempotencyRecords.get(normalizeIdempotencyKey(idempotencyKey));
      return found ? structuredClone(found) : null;
    },
    async saveIdempotencyRecord(record) {
      const key = normalizeIdempotencyKey(record.idempotencyKey);
      idempotencyRecords.set(key, structuredClone({ ...record, idempotencyKey: key }));
    },
    async deleteIdempotencyRecord(idempotencyKey) {
      idempotencyRecords.delete(normalizeIdempotencyKey(idempotencyKey));
    },
    async commitSelectedArticles(articles) {
      for (const a of articles) {
        selected.push(structuredClone(a));
      }
    },
    async listSelectedArticles() {
      return selected.map((a) => structuredClone(a));
    },
    async saveSuppressionTelemetry(record) {
      telemetry.push(structuredClone(record));
    },
    async listSuppressionTelemetry() {
      return telemetry.map((t) => structuredClone(t));
    },
    async saveAuditRecord(record) {
      audits.push(structuredClone(record));
    },
    async listAuditRecords() {
      return audits.map((a) => structuredClone(a));
    },
  };

  const outbox: FreshnessSlaIdempotencyOutboxPort = {
    async append(event) {
      if (events.length >= FRESHNESS_SLA_IDEMPOTENCY_DEFAULTS.maxOutboxEvents) {
        events.shift();
      }
      events.push(structuredClone(event));
    },
  };

  return {
    store,
    outbox,
    outboxEvents: () => events.map((e) => structuredClone(e)),
  };
}

export class EvNewsFeedFreshnessSlaIdempotencyGuardService {
  private readonly freshnessWindowMs: number;
  private readonly maxFutureSkewMs: number;
  private readonly slaWindowMinutes: number;
  private readonly idempotencyTtlMs: number;

  constructor(
    private readonly store: FreshnessSlaIdempotencyStorePort,
    private readonly outbox: FreshnessSlaIdempotencyOutboxPort,
    private readonly options: {
      freshnessWindowHours?: number;
      maxFutureSkewMinutes?: number;
      idempotencyTtlSeconds?: number;
      now?: () => Date;
      envSource?: Record<string, string | undefined>;
    } = {},
  ) {
    const cfg = parseFreshnessSlaIdempotencyConfig(
      {
        freshnessWindowHours: options.freshnessWindowHours,
        maxFutureSkewMinutes: options.maxFutureSkewMinutes,
        idempotencyTtlSeconds: options.idempotencyTtlSeconds,
      },
      options.envSource,
    );
    this.freshnessWindowMs = cfg.freshnessWindowHours * 60 * 60 * 1000;
    this.maxFutureSkewMs = cfg.maxFutureSkewMinutes * 60 * 1000;
    this.slaWindowMinutes = Math.round(cfg.freshnessWindowHours * 60);
    this.idempotencyTtlMs = cfg.idempotencyTtlSeconds * 1000;
  }

  private currentDate(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private evaluateArticle(
    article: IdempotentFreshnessArticleCandidate,
    nowMs: number,
  ):
    | { ok: true; ageMinutes: number }
    | { ok: false; reason: FeedFreshnessIdempotencyErrorCode; message: string; ageMinutes: number | null } {
    const articleId = typeof article.articleId === "string" ? article.articleId.trim() : "";
    if (!articleId) {
      return {
        ok: false,
        reason: "MISSING_ARTICLE_ID",
        message: "Article candidate is missing a non-empty articleId.",
        ageMinutes: null,
      };
    }
    const raw = typeof article.publishedAt === "string" ? article.publishedAt.trim() : "";
    if (!raw) {
      return {
        ok: false,
        reason: "MISSING_TIMESTAMP",
        message: `Article '${articleId}' is missing publishedAt timestamp.`,
        ageMinutes: null,
      };
    }
    const parsedMs = Date.parse(raw);
    if (!Number.isFinite(parsedMs)) {
      return {
        ok: false,
        reason: "INVALID_TIMESTAMP",
        message: `Article '${articleId}' has invalid publishedAt timestamp '${raw}'.`,
        ageMinutes: null,
      };
    }
    const ageMs = nowMs - parsedMs;
    const ageMinutes = Math.round(ageMs / 60_000);
    if (parsedMs > nowMs + this.maxFutureSkewMs) {
      return {
        ok: false,
        reason: "FUTURE_TIMESTAMP",
        message: `Article '${articleId}' timestamp '${raw}' exceeds allowed future skew.`,
        ageMinutes,
      };
    }
    if (ageMs > this.freshnessWindowMs) {
      return {
        ok: false,
        reason: "STALE_ARTICLE",
        message: `Article '${articleId}' exceeds freshness SLA (${ageMinutes}m > ${this.slaWindowMinutes}m).`,
        ageMinutes,
      };
    }
    return { ok: true, ageMinutes };
  }

  private async recordSuppression(
    idempotencyKey: string,
    digestId: string,
    article: IdempotentFreshnessArticleCandidate,
    reason: FeedFreshnessIdempotencyErrorCode,
    ageMinutes: number | null,
    now: Date,
  ): Promise<IdempotentStaleSuppressionTelemetryRecord> {
    const normalizedArticleId = String(article.articleId || "").trim() || "unknown-article";
    const record: IdempotentStaleSuppressionTelemetryRecord = {
      id: crypto.randomUUID(),
      idempotencyKey,
      digestId,
      articleId: normalizedArticleId,
      sourceUrl: article.sourceUrl,
      publishedAt: article.publishedAt ?? null,
      ageMinutes,
      slaWindowMinutes: this.slaWindowMinutes,
      reason,
      suppressedAt: now.toISOString(),
    };
    await this.store.saveSuppressionTelemetry(record);
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/freshness-sla-idempotency-guard",
      type: "den.news.article.stale_suppressed.v1",
      subject: `${digestId}:${normalizedArticleId}`,
      time: now.toISOString(),
      datacontenttype: "application/json",
      data: {
        idempotencyKey,
        digestId,
        articleId: normalizedArticleId,
        sourceUrl: article.sourceUrl,
        publishedAt: article.publishedAt ?? null,
        ageMinutes,
        slaWindowMinutes: this.slaWindowMinutes,
        reason,
      },
    });
    return record;
  }

  async filterFreshArticlesIdempotently(
    idempotencyKey: string,
    digestId: string,
    articles: IdempotentFreshnessArticleCandidate[],
  ): Promise<IdempotentFilterFreshResult> {
    const normalizedKey = normalizeIdempotencyKey(idempotencyKey);
    if (!normalizedKey) {
      throw new FeedFreshnessSlaIdempotencyError(
        "MISSING_IDEMPOTENCY_KEY",
        "Request must include a non-empty idempotencyKey.",
      );
    }
    const trimmedDigestId = String(digestId || "").trim();
    if (!trimmedDigestId || !Array.isArray(articles)) {
      throw new FeedFreshnessSlaIdempotencyError(
        "EMPTY_DIGEST",
        "Digest must include a non-empty digestId and an article list.",
      );
    }

    const now = this.currentDate();
    const nowMs = now.getTime();
    const payloadHash = computeFreshnessDigestPayloadHash(trimmedDigestId, articles);
    const existing = await this.store.getIdempotencyRecord(normalizedKey);
    if (existing) {
      const expiresMs = Date.parse(existing.expiresAt);
      if (Number.isFinite(expiresMs) && nowMs < expiresMs) {
        if (existing.kind === "filter" && existing.payloadHash === payloadHash && existing.filterResult) {
          return {
            ...structuredClone(existing.filterResult),
            replayed: true,
          };
        }
        const fallbackArticle: IdempotentFreshnessArticleCandidate = articles[0] ?? {
          articleId: "unknown-article",
          title: "",
          sourceUrl: "",
        };
        await this.recordSuppression(
          normalizedKey,
          trimmedDigestId,
          fallbackArticle,
          "IDEMPOTENCY_KEY_CONFLICT",
          null,
          now,
        );
        throw new FeedFreshnessSlaIdempotencyError(
          "IDEMPOTENCY_KEY_CONFLICT",
          `Idempotency key '${normalizedKey}' was already used for a different payload.`,
        );
      }
      await this.store.deleteIdempotencyRecord(normalizedKey);
    }

    const fresh: IdempotentFreshnessArticleCandidate[] = [];
    const suppressed: IdempotentStaleSuppressionTelemetryRecord[] = [];
    for (const article of articles) {
      const check = this.evaluateArticle(article, nowMs);
      if (check.ok) {
        fresh.push(structuredClone({ ...article, articleId: article.articleId.trim() }));
      } else {
        const record = await this.recordSuppression(
          normalizedKey,
          trimmedDigestId,
          article,
          check.reason,
          check.ageMinutes,
          now,
        );
        suppressed.push(record);
      }
    }

    const baseResult: Omit<IdempotentFilterFreshResult, "replayed"> = {
      idempotencyKey: normalizedKey,
      digestId: trimmedDigestId,
      payloadHash,
      fresh,
      suppressed,
    };
    await this.store.saveIdempotencyRecord({
      idempotencyKey: normalizedKey,
      kind: "filter",
      payloadHash,
      filterResult: baseResult,
      createdAt: now.toISOString(),
      expiresAt: new Date(nowMs + this.idempotencyTtlMs).toISOString(),
    });
    return {
      ...structuredClone(baseResult),
      replayed: false,
    };
  }

  async validateAndSelectFreshDigestIdempotently(
    request: IdempotentFreshDigestRequest,
  ): Promise<IdempotentFreshDigestResult> {
    const idempotencyKey = normalizeIdempotencyKey(request.idempotencyKey);
    if (!idempotencyKey) {
      throw new FeedFreshnessSlaIdempotencyError(
        "MISSING_IDEMPOTENCY_KEY",
        "Request must include a non-empty idempotencyKey.",
      );
    }
    const digestId = String(request.digestId || "").trim();
    if (!digestId || !Array.isArray(request.articles) || request.articles.length === 0) {
      throw new FeedFreshnessSlaIdempotencyError(
        "EMPTY_DIGEST",
        "Digest must include a digestId and at least one article.",
      );
    }

    const now = this.currentDate();
    const nowMs = now.getTime();
    const payloadHash = computeFreshnessDigestPayloadHash(digestId, request.articles);

    // Phase 1: Check idempotency key within TTL before executing side effects
    const existing = await this.store.getIdempotencyRecord(idempotencyKey);
    if (existing) {
      const expiresMs = Date.parse(existing.expiresAt);
      if (Number.isFinite(expiresMs) && nowMs < expiresMs) {
        if (existing.kind === "select" && existing.payloadHash === payloadHash && existing.selectResult) {
          await this.store.saveAuditRecord({
            id: crypto.randomUUID(),
            idempotencyKey,
            digestId,
            outcome: "REPLAYED",
            articleCount: existing.selectResult.selectedCount,
            recordedAt: now.toISOString(),
          });
          return {
            ...structuredClone(existing.selectResult),
            replayed: true,
          };
        }

        await this.recordSuppression(
          idempotencyKey,
          digestId,
          request.articles[0],
          "IDEMPOTENCY_KEY_CONFLICT",
          null,
          now,
        );
        await this.store.saveAuditRecord({
          id: crypto.randomUUID(),
          idempotencyKey,
          digestId,
          outcome: "REJECTED",
          articleCount: request.articles.length,
          reason: "IDEMPOTENCY_KEY_CONFLICT",
          recordedAt: now.toISOString(),
        });
        throw new FeedFreshnessSlaIdempotencyError(
          "IDEMPOTENCY_KEY_CONFLICT",
          `Idempotency key '${idempotencyKey}' was already used for a different payload.`,
          String(request.articles[0].articleId || "").trim() || undefined,
        );
      }
      await this.store.deleteIdempotencyRecord(idempotencyKey);
    }

    // Phase 2: Validate every article atomically before any persistence (fail-closed)
    const normalizedArticles: IdempotentFreshnessArticleCandidate[] = [];
    for (const article of request.articles) {
      const check = this.evaluateArticle(article, nowMs);
      if (!check.ok) {
        await this.recordSuppression(idempotencyKey, digestId, article, check.reason, check.ageMinutes, now);
        await this.store.saveAuditRecord({
          id: crypto.randomUUID(),
          idempotencyKey,
          digestId,
          outcome: "REJECTED",
          articleCount: request.articles.length,
          reason: check.reason,
          recordedAt: now.toISOString(),
        });
        const errArticleId = String(article.articleId || "").trim() || undefined;
        throw new FeedFreshnessSlaIdempotencyError(check.reason, check.message, errArticleId);
      }
      normalizedArticles.push(structuredClone({ ...article, articleId: article.articleId.trim() }));
    }

    // Phase 3: Atomic commit + idempotency record + audit + CloudEvents outbox
    const evaluatedAt = now.toISOString();
    const baseResult: Omit<IdempotentFreshDigestResult, "replayed"> = {
      idempotencyKey,
      digestId,
      payloadHash,
      selectedCount: normalizedArticles.length,
      selectedArticleIds: normalizedArticles.map((a) => a.articleId),
      evaluatedAt,
    };

    await this.store.commitSelectedArticles(normalizedArticles);
    await this.store.saveIdempotencyRecord({
      idempotencyKey,
      kind: "select",
      payloadHash,
      selectResult: baseResult,
      createdAt: evaluatedAt,
      expiresAt: new Date(nowMs + this.idempotencyTtlMs).toISOString(),
    });
    await this.store.saveAuditRecord({
      id: crypto.randomUUID(),
      idempotencyKey,
      digestId,
      outcome: "SELECTED",
      articleCount: normalizedArticles.length,
      recordedAt: evaluatedAt,
    });
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/freshness-sla-idempotency-guard",
      type: "den.news.freshness_sla.verified.v1",
      subject: digestId,
      time: evaluatedAt,
      datacontenttype: "application/json",
      data: {
        idempotencyKey,
        digestId,
        payloadHash,
        selectedCount: normalizedArticles.length,
        slaWindowMinutes: this.slaWindowMinutes,
      },
    });

    return {
      ...structuredClone(baseResult),
      replayed: false,
    };
  }
}
