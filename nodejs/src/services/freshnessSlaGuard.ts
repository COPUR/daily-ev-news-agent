import crypto from "node:crypto";

export type FeedFreshnessErrorCode =
  | "MISSING_ARTICLE_ID"
  | "MISSING_TIMESTAMP"
  | "INVALID_TIMESTAMP"
  | "STALE_ARTICLE"
  | "FUTURE_TIMESTAMP"
  | "EMPTY_DIGEST";

export class FeedFreshnessSlaError extends Error {
  constructor(
    public readonly code: FeedFreshnessErrorCode,
    message: string,
    public readonly articleId?: string,
  ) {
    super(message);
    this.name = "FeedFreshnessSlaError";
  }
}

export type FreshnessArticleCandidate = {
  articleId: string;
  title: string;
  sourceUrl: string;
  publishedAt?: string | null;
};

export type FreshDigestRequest = {
  digestId: string;
  articles: FreshnessArticleCandidate[];
};

export type FreshDigestResult = {
  digestId: string;
  selectedCount: number;
  selectedArticleIds: string[];
  evaluatedAt: string;
};

export type StaleSuppressionTelemetryRecord = {
  id: string;
  digestId: string;
  articleId: string;
  sourceUrl: string;
  publishedAt: string | null;
  ageMinutes: number | null;
  slaWindowMinutes: number;
  reason: FeedFreshnessErrorCode;
  suppressedAt: string;
};

export type FreshnessAuditRecord = {
  id: string;
  digestId: string;
  outcome: "SELECTED" | "REJECTED";
  articleCount: number;
  reason?: FeedFreshnessErrorCode;
  recordedAt: string;
};

export type FreshnessSlaOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/freshness-sla-guard";
  type: "den.news.freshness_sla.verified.v1" | "den.news.article.stale_suppressed.v1";
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};

export interface FreshnessSlaStorePort {
  commitSelectedArticles(articles: FreshnessArticleCandidate[]): Promise<void>;
  listSelectedArticles(): Promise<FreshnessArticleCandidate[]>;
  saveSuppressionTelemetry(record: StaleSuppressionTelemetryRecord): Promise<void>;
  listSuppressionTelemetry(): Promise<StaleSuppressionTelemetryRecord[]>;
  saveAuditRecord(record: FreshnessAuditRecord): Promise<void>;
  listAuditRecords(): Promise<FreshnessAuditRecord[]>;
}

export interface FreshnessSlaOutboxPort {
  append(event: FreshnessSlaOutboxEvent): Promise<void>;
}

export const FRESHNESS_SLA_DEFAULTS = {
  freshnessWindowHours: 24,
  maxFutureSkewMinutes: 15,
} as const;

function parseEnvNumber(raw: string | undefined): number {
  if (typeof raw !== "string") return Number.NaN;
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  return Number(trimmed);
}

export function parseFreshnessSlaConfig(
  overrides: { freshnessWindowHours?: number; maxFutureSkewMinutes?: number } = {},
  envSource: Record<string, string | undefined> = process.env,
): { freshnessWindowHours: number; maxFutureSkewMinutes: number } {
  const envHours = parseEnvNumber(envSource.DEN_FEED_FRESHNESS_SLA_HOURS);
  const freshnessWindowHours =
    typeof overrides.freshnessWindowHours === "number" &&
    Number.isFinite(overrides.freshnessWindowHours) &&
    overrides.freshnessWindowHours > 0
      ? overrides.freshnessWindowHours
      : Number.isFinite(envHours) && envHours > 0
        ? envHours
        : FRESHNESS_SLA_DEFAULTS.freshnessWindowHours;

  const envSkew = parseEnvNumber(envSource.DEN_FEED_MAX_FUTURE_SKEW_MINUTES);
  const maxFutureSkewMinutes =
    typeof overrides.maxFutureSkewMinutes === "number" &&
    Number.isFinite(overrides.maxFutureSkewMinutes) &&
    overrides.maxFutureSkewMinutes >= 0
      ? overrides.maxFutureSkewMinutes
      : Number.isFinite(envSkew) && envSkew >= 0
        ? envSkew
        : FRESHNESS_SLA_DEFAULTS.maxFutureSkewMinutes;

  return { freshnessWindowHours, maxFutureSkewMinutes };
}

export function createInMemoryFreshnessSlaPorts() {
  const selected: FreshnessArticleCandidate[] = [];
  const telemetry: StaleSuppressionTelemetryRecord[] = [];
  const audits: FreshnessAuditRecord[] = [];
  const events: FreshnessSlaOutboxEvent[] = [];

  const store: FreshnessSlaStorePort = {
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

  const outbox: FreshnessSlaOutboxPort = {
    async append(event) {
      events.push(structuredClone(event));
    },
  };

  return {
    store,
    outbox,
    outboxEvents: () => events.map((e) => structuredClone(e)),
  };
}

export class EvNewsFeedFreshnessSlaGuardService {
  private readonly freshnessWindowMs: number;
  private readonly maxFutureSkewMs: number;
  private readonly slaWindowMinutes: number;

  constructor(
    private readonly store: FreshnessSlaStorePort,
    private readonly outbox: FreshnessSlaOutboxPort,
    private readonly options: {
      freshnessWindowHours?: number;
      maxFutureSkewMinutes?: number;
      now?: () => Date;
      envSource?: Record<string, string | undefined>;
    } = {},
  ) {
    const cfg = parseFreshnessSlaConfig(
      {
        freshnessWindowHours: options.freshnessWindowHours,
        maxFutureSkewMinutes: options.maxFutureSkewMinutes,
      },
      options.envSource,
    );
    this.freshnessWindowMs = cfg.freshnessWindowHours * 60 * 60 * 1000;
    this.maxFutureSkewMs = cfg.maxFutureSkewMinutes * 60 * 1000;
    this.slaWindowMinutes = Math.round(cfg.freshnessWindowHours * 60);
  }

  private currentDate(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private evaluateArticle(
    article: FreshnessArticleCandidate,
    nowMs: number,
  ):
    | { ok: true; ageMinutes: number }
    | { ok: false; reason: FeedFreshnessErrorCode; message: string; ageMinutes: number | null } {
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
    digestId: string,
    article: FreshnessArticleCandidate,
    reason: FeedFreshnessErrorCode,
    ageMinutes: number | null,
    now: Date,
  ): Promise<StaleSuppressionTelemetryRecord> {
    const normalizedArticleId = String(article.articleId || "").trim() || "unknown-article";
    const record: StaleSuppressionTelemetryRecord = {
      id: crypto.randomUUID(),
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
      source: "/den/services/freshness-sla-guard",
      type: "den.news.article.stale_suppressed.v1",
      subject: `${digestId}:${normalizedArticleId}`,
      time: now.toISOString(),
      datacontenttype: "application/json",
      data: {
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

  async filterFreshArticles(
    digestId: string,
    articles: FreshnessArticleCandidate[],
  ): Promise<{
    fresh: FreshnessArticleCandidate[];
    suppressed: StaleSuppressionTelemetryRecord[];
  }> {
    const trimmedDigestId = String(digestId || "").trim();
    if (!trimmedDigestId || !Array.isArray(articles)) {
      throw new FeedFreshnessSlaError(
        "EMPTY_DIGEST",
        "Digest must include a non-empty digestId and an article list.",
      );
    }

    const now = this.currentDate();
    const nowMs = now.getTime();
    const fresh: FreshnessArticleCandidate[] = [];
    const suppressed: StaleSuppressionTelemetryRecord[] = [];

    for (const article of articles) {
      const check = this.evaluateArticle(article, nowMs);
      if (check.ok) {
        fresh.push(structuredClone({ ...article, articleId: article.articleId.trim() }));
      } else {
        const record = await this.recordSuppression(
          trimmedDigestId,
          article,
          check.reason,
          check.ageMinutes,
          now,
        );
        suppressed.push(record);
      }
    }

    return { fresh, suppressed };
  }

  async validateAndSelectFreshDigest(request: FreshDigestRequest): Promise<FreshDigestResult> {
    const digestId = String(request.digestId || "").trim();
    if (!digestId || !Array.isArray(request.articles) || request.articles.length === 0) {
      throw new FeedFreshnessSlaError(
        "EMPTY_DIGEST",
        "Digest must include a digestId and at least one article.",
      );
    }

    const now = this.currentDate();
    const nowMs = now.getTime();
    const normalizedArticles: FreshnessArticleCandidate[] = [];

    // Phase 1: Validate every article atomically before any persistence (fail-closed)
    for (const article of request.articles) {
      const check = this.evaluateArticle(article, nowMs);
      if (!check.ok) {
        await this.recordSuppression(digestId, article, check.reason, check.ageMinutes, now);
        await this.store.saveAuditRecord({
          id: crypto.randomUUID(),
          digestId,
          outcome: "REJECTED",
          articleCount: request.articles.length,
          reason: check.reason,
          recordedAt: now.toISOString(),
        });
        const errArticleId = String(article.articleId || "").trim() || undefined;
        throw new FeedFreshnessSlaError(check.reason, check.message, errArticleId);
      }
      normalizedArticles.push(structuredClone({ ...article, articleId: article.articleId.trim() }));
    }

    // Phase 2: Atomic commit after full validation
    await this.store.commitSelectedArticles(normalizedArticles);
    await this.store.saveAuditRecord({
      id: crypto.randomUUID(),
      digestId,
      outcome: "SELECTED",
      articleCount: normalizedArticles.length,
      recordedAt: now.toISOString(),
    });
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/freshness-sla-guard",
      type: "den.news.freshness_sla.verified.v1",
      subject: digestId,
      time: now.toISOString(),
      datacontenttype: "application/json",
      data: {
        digestId,
        selectedCount: normalizedArticles.length,
        slaWindowMinutes: this.slaWindowMinutes,
      },
    });

    return {
      digestId,
      selectedCount: normalizedArticles.length,
      selectedArticleIds: normalizedArticles.map((a) => a.articleId),
      evaluatedAt: now.toISOString(),
    };
  }
}
