import crypto from "node:crypto";

export type FeedFreshnessSlaErrorCode =
  | "EMPTY_FEED_BATCH"
  | "MISSING_ARTICLE_TIMESTAMP"
  | "INVALID_ARTICLE_TIMESTAMP"
  | "FUTURE_ARTICLE_TIMESTAMP"
  | "STALE_ARTICLE_EXCEEDED_SLA";

export class FeedFreshnessSlaError extends Error {
  constructor(
    public readonly code: FeedFreshnessSlaErrorCode,
    message: string,
    public readonly articleId?: string,
    public readonly publishedAtRaw?: string | null,
    public readonly ageMinutes?: number | null,
  ) {
    super(message);
    this.name = "FeedFreshnessSlaError";
  }
}

export type FreshnessSlaConfig = {
  maxAgeHours: number;
  maxFutureSkewMinutes: number;
  requireExplicitTimezone: boolean;
};

export type FeedArticleCandidate = {
  articleId: string;
  title: string;
  sourceUrl: string;
  publishedAt?: string | null;
};

export type VerifiedFreshArticle = {
  articleId: string;
  title: string;
  sourceUrl: string;
  verifiedPublishedAt: string;
  ageMinutes: number;
};

export type FreshnessSlaBatchRequest = {
  digestId: string;
  articles: FeedArticleCandidate[];
};

export type FreshnessSlaSelectionResult = {
  digestId: string;
  selectedCount: number;
  selectedArticles: VerifiedFreshArticle[];
  evaluatedAt: string;
};

export type SuppressedArticleTelemetryRecord = {
  id: string;
  digestId: string;
  articleId: string;
  sourceUrl: string;
  publishedAtRaw: string | null;
  reason: FeedFreshnessSlaErrorCode;
  ageMinutes: number | null;
  maxAgeHours: number;
  suppressedAt: string;
};

export type FreshnessSlaAuditRecord = {
  id: string;
  digestId: string;
  outcome: "SELECTED" | "REJECTED";
  articleCount: number;
  reason?: FeedFreshnessSlaErrorCode;
  recordedAt: string;
};

export type FeedFreshnessOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/ingestion/feed-freshness-sla-guard";
  type: "den.news.feed.freshness_verified.v1" | "den.news.article.stale_suppressed.v1";
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};

export interface FeedFreshnessSlaStorePort {
  commitSelectedArticles(articles: VerifiedFreshArticle[]): Promise<void>;
  listSelectedArticles(): Promise<VerifiedFreshArticle[]>;
  saveSuppressedTelemetry(record: SuppressedArticleTelemetryRecord): Promise<void>;
  listSuppressedTelemetry(): Promise<SuppressedArticleTelemetryRecord[]>;
  saveAuditRecord(record: FreshnessSlaAuditRecord): Promise<void>;
  listAuditRecords(): Promise<FreshnessSlaAuditRecord[]>;
}

export interface FeedFreshnessSlaOutboxPort {
  append(event: FeedFreshnessOutboxEvent): Promise<void>;
}

const DEFAULT_MAX_AGE_HOURS = 24;
const DEFAULT_MAX_FUTURE_SKEW_MINUTES = 15;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const EXPLICIT_TZ_PATTERN = /(?:Z|[+-]\d{2}:\d{2})$/i;

function parsePositiveNumber(raw: string | undefined, fallback: number): number {
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function parseNonNegativeNumber(raw: string | undefined, fallback: number): number {
  if (raw == null || raw.trim() === "") return fallback;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

export function parseFreshnessSlaConfig(
  override?: Partial<FreshnessSlaConfig>,
  envSource: Record<string, string | undefined> = process.env,
): FreshnessSlaConfig {
  const envMaxAge = parsePositiveNumber(envSource.DEN_FEED_FRESHNESS_MAX_AGE_HOURS, DEFAULT_MAX_AGE_HOURS);
  const envFutureSkew = parseNonNegativeNumber(
    envSource.DEN_FEED_MAX_FUTURE_SKEW_MINUTES,
    DEFAULT_MAX_FUTURE_SKEW_MINUTES,
  );
  const envRequireTz =
    String(envSource.DEN_FEED_REQUIRE_EXPLICIT_TIMEZONE ?? "true")
      .trim()
      .toLowerCase() !== "false";

  return {
    maxAgeHours:
      override?.maxAgeHours != null && Number.isFinite(override.maxAgeHours) && override.maxAgeHours > 0
        ? override.maxAgeHours
        : envMaxAge,
    maxFutureSkewMinutes:
      override?.maxFutureSkewMinutes != null &&
      Number.isFinite(override.maxFutureSkewMinutes) &&
      override.maxFutureSkewMinutes >= 0
        ? override.maxFutureSkewMinutes
        : envFutureSkew,
    requireExplicitTimezone: override?.requireExplicitTimezone ?? envRequireTz,
  };
}

export function verifyArticleTimestamp(
  rawTimestamp: string | null | undefined,
  now: Date,
  config: FreshnessSlaConfig,
  articleId?: string,
): { verifiedPublishedAt: string; ageMinutes: number } {
  const trimmed = String(rawTimestamp ?? "").trim();
  if (!trimmed) {
    throw new FeedFreshnessSlaError(
      "MISSING_ARTICLE_TIMESTAMP",
      "Article is missing a verified publication timestamp.",
      articleId,
      null,
      null,
    );
  }

  if (config.requireExplicitTimezone && !EXPLICIT_TZ_PATTERN.test(trimmed)) {
    throw new FeedFreshnessSlaError(
      "INVALID_ARTICLE_TIMESTAMP",
      `Article timestamp must include an explicit UTC or offset timezone: ${trimmed}`,
      articleId,
      trimmed,
      null,
    );
  }

  const parsedEpochMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedEpochMs)) {
    throw new FeedFreshnessSlaError(
      "INVALID_ARTICLE_TIMESTAMP",
      `Article timestamp is not a valid date: ${trimmed}`,
      articleId,
      trimmed,
      null,
    );
  }

  const nowMs = now.getTime();
  const deltaMs = nowMs - parsedEpochMs;
  const maxFutureSkewMs = config.maxFutureSkewMinutes * MINUTE_MS;
  if (deltaMs < -maxFutureSkewMs) {
    throw new FeedFreshnessSlaError(
      "FUTURE_ARTICLE_TIMESTAMP",
      `Article timestamp exceeds future clock skew tolerance (${config.maxFutureSkewMinutes}m): ${trimmed}`,
      articleId,
      trimmed,
      Math.round(deltaMs / MINUTE_MS),
    );
  }

  const maxAgeMs = config.maxAgeHours * HOUR_MS;
  const ageMinutes = Math.max(0, Math.round(deltaMs / MINUTE_MS));
  if (deltaMs > maxAgeMs) {
    throw new FeedFreshnessSlaError(
      "STALE_ARTICLE_EXCEEDED_SLA",
      `Article age (${ageMinutes}m) exceeds configured freshness SLA (${config.maxAgeHours}h): ${trimmed}`,
      articleId,
      trimmed,
      ageMinutes,
    );
  }

  return {
    verifiedPublishedAt: new Date(parsedEpochMs).toISOString(),
    ageMinutes,
  };
}

export function createInMemoryFeedFreshnessSlaPorts() {
  const selected: VerifiedFreshArticle[] = [];
  const suppressed: SuppressedArticleTelemetryRecord[] = [];
  const audits: FreshnessSlaAuditRecord[] = [];
  const events: FeedFreshnessOutboxEvent[] = [];

  const store: FeedFreshnessSlaStorePort = {
    async commitSelectedArticles(articles: VerifiedFreshArticle[]) {
      selected.push(...articles);
    },
    async listSelectedArticles() {
      return [...selected];
    },
    async saveSuppressedTelemetry(record: SuppressedArticleTelemetryRecord) {
      suppressed.push(record);
    },
    async listSuppressedTelemetry() {
      return [...suppressed];
    },
    async saveAuditRecord(record: FreshnessSlaAuditRecord) {
      audits.push(record);
    },
    async listAuditRecords() {
      return [...audits];
    },
  };

  const outbox: FeedFreshnessSlaOutboxPort = {
    async append(event: FeedFreshnessOutboxEvent) {
      events.push(event);
    },
  };

  return {
    store,
    outbox,
    outboxEvents: () => [...events],
  };
}

export class EvNewsFeedFreshnessSlaGuardService {
  private readonly config: FreshnessSlaConfig;

  constructor(
    private readonly store: FeedFreshnessSlaStorePort,
    private readonly outbox: FeedFreshnessSlaOutboxPort,
    private readonly options: Partial<FreshnessSlaConfig> & {
      now?: () => Date;
      envSource?: Record<string, string | undefined>;
    } = {},
  ) {
    this.config = parseFreshnessSlaConfig(options, options.envSource ?? process.env);
  }

  private currentDate(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private async suppressAndFailClosed(
    digestId: string,
    article: FeedArticleCandidate,
    err: FeedFreshnessSlaError,
    articleCount: number,
    now: Date,
  ): Promise<never> {
    const nowIso = now.toISOString();
    const record: SuppressedArticleTelemetryRecord = {
      id: crypto.randomUUID(),
      digestId,
      articleId: article.articleId,
      sourceUrl: article.sourceUrl,
      publishedAtRaw: err.publishedAtRaw ?? null,
      reason: err.code,
      ageMinutes: err.ageMinutes ?? null,
      maxAgeHours: this.config.maxAgeHours,
      suppressedAt: nowIso,
    };

    await this.store.saveSuppressedTelemetry(record);
    await this.store.saveAuditRecord({
      id: crypto.randomUUID(),
      digestId,
      outcome: "REJECTED",
      articleCount,
      reason: err.code,
      recordedAt: nowIso,
    });
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/ingestion/feed-freshness-sla-guard",
      type: "den.news.article.stale_suppressed.v1",
      subject: `${digestId}:${article.articleId}`,
      time: nowIso,
      datacontenttype: "application/json",
      data: {
        digestId,
        articleId: article.articleId,
        sourceUrl: article.sourceUrl,
        publishedAtRaw: record.publishedAtRaw,
        reason: err.code,
        ageMinutes: record.ageMinutes,
        maxAgeHours: this.config.maxAgeHours,
      },
    });
    throw err;
  }

  async selectFreshArticles(request: FreshnessSlaBatchRequest): Promise<FreshnessSlaSelectionResult> {
    const digestId = String(request.digestId || "").trim();
    if (!digestId || !Array.isArray(request.articles) || request.articles.length === 0) {
      throw new FeedFreshnessSlaError(
        "EMPTY_FEED_BATCH",
        "Feed freshness batch must include a digestId and at least one article.",
      );
    }

    const now = this.currentDate();
    const verifiedArticles: VerifiedFreshArticle[] = [];

    for (const article of request.articles) {
      try {
        const verified = verifyArticleTimestamp(article.publishedAt, now, this.config, article.articleId);
        verifiedArticles.push({
          articleId: article.articleId,
          title: article.title,
          sourceUrl: article.sourceUrl,
          verifiedPublishedAt: verified.verifiedPublishedAt,
          ageMinutes: verified.ageMinutes,
        });
      } catch (err) {
        const slaError =
          err instanceof FeedFreshnessSlaError
            ? err
            : new FeedFreshnessSlaError(
                "INVALID_ARTICLE_TIMESTAMP",
                err instanceof Error ? err.message : "Invalid article timestamp",
                article.articleId,
                article.publishedAt ?? null,
                null,
              );
        await this.suppressAndFailClosed(digestId, article, slaError, request.articles.length, now);
      }
    }

    const nowIso = now.toISOString();
    await this.store.commitSelectedArticles(verifiedArticles);
    await this.store.saveAuditRecord({
      id: crypto.randomUUID(),
      digestId,
      outcome: "SELECTED",
      articleCount: verifiedArticles.length,
      recordedAt: nowIso,
    });
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/ingestion/feed-freshness-sla-guard",
      type: "den.news.feed.freshness_verified.v1",
      subject: digestId,
      time: nowIso,
      datacontenttype: "application/json",
      data: {
        digestId,
        selectedCount: verifiedArticles.length,
        maxAgeHours: this.config.maxAgeHours,
        articleIds: verifiedArticles.map((a) => a.articleId),
      },
    });

    return {
      digestId,
      selectedCount: verifiedArticles.length,
      selectedArticles: verifiedArticles,
      evaluatedAt: nowIso,
    };
  }
}
