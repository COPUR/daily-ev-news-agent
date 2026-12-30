import crypto from "node:crypto";

export const FRESHNESS_SLA_INPUT_VALIDATION_DEFAULTS = {
  freshnessWindowHours: 24,
  maxFutureSkewMinutes: 15,
  maxArticlesPerDigest: 50,
  maxTitleLength: 240,
  maxUrlLength: 2048,
  maxOutboxEvents: 512,
} as const;

const FORBIDDEN_OWN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const UNSAFE_MARKUP_REGEX = /<\s*\/?\s*(script|iframe|object|embed|svg|style)\b|javascript\s*:/i;

export type FeedFreshnessInputValidationErrorCode =
  | "MALFORMED_PAYLOAD"
  | "INVALID_DIGEST_ID"
  | "EMPTY_DIGEST"
  | "DIGEST_TOO_LARGE"
  | "INVALID_ARTICLE_ID"
  | "DUPLICATE_ARTICLE_ID"
  | "INVALID_TITLE"
  | "INVALID_SOURCE_URL"
  | "MISSING_TIMESTAMP"
  | "INVALID_TIMESTAMP"
  | "FUTURE_TIMESTAMP"
  | "STALE_ARTICLE";

export class FeedFreshnessSlaInputValidationError extends Error {
  constructor(
    public readonly code: FeedFreshnessInputValidationErrorCode,
    message: string,
    public readonly subjectId?: string,
  ) {
    super(message);
    this.name = "FeedFreshnessSlaInputValidationError";
  }
}

export type ValidatedFreshnessArticle = {
  articleId: string;
  title: string;
  sourceUrl: string;
  publishedAt: string;
};

export type ValidatedFreshDigestResult = {
  digestId: string;
  selectedCount: number;
  selectedArticleIds: string[];
  digestFingerprint: string;
  evaluatedAt: string;
};

export type ValidatedStaleSuppressionTelemetryRecord = {
  id: string;
  digestId: string;
  articleId: string;
  sourceUrl: string;
  publishedAt: string | null;
  ageMinutes: number | null;
  slaWindowMinutes: number;
  reason: FeedFreshnessInputValidationErrorCode;
  actorRole: string;
  suppressedAt: string;
};

export type ValidatedFilterFreshResult = {
  digestId: string;
  fresh: ValidatedFreshnessArticle[];
  suppressed: ValidatedStaleSuppressionTelemetryRecord[];
};

export type FreshnessInputValidationAuditRecord = {
  id: string;
  digestId: string;
  outcome: "ACCEPTED" | "REJECTED";
  articleCount: number;
  reason?: FeedFreshnessInputValidationErrorCode;
  actorRole: string;
  recordedAt: string;
};

export type FreshnessSlaInputValidationOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/freshness-sla-input-validation-guard";
  type: "den.news.freshness_sla.input_validated.v1" | "den.news.article.stale_suppressed.v1";
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};

export interface FreshnessSlaInputValidationStorePort {
  commitSelectedArticles(articles: ValidatedFreshnessArticle[]): Promise<void>;
  listSelectedArticles(): Promise<ValidatedFreshnessArticle[]>;
  saveSuppressionTelemetry(record: ValidatedStaleSuppressionTelemetryRecord): Promise<void>;
  listSuppressionTelemetry(): Promise<ValidatedStaleSuppressionTelemetryRecord[]>;
  saveAuditRecord(record: FreshnessInputValidationAuditRecord): Promise<void>;
  listAuditRecords(): Promise<FreshnessInputValidationAuditRecord[]>;
}

export interface FreshnessSlaInputValidationOutboxPort {
  append(event: FreshnessSlaInputValidationOutboxEvent): Promise<void>;
}

function parseEnvNumber(raw: string | undefined): number {
  if (typeof raw !== "string") return Number.NaN;
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  return Number(trimmed);
}

export function parseFreshnessSlaInputValidationConfig(
  overrides: {
    freshnessWindowHours?: number;
    maxFutureSkewMinutes?: number;
    maxArticlesPerDigest?: number;
    maxTitleLength?: number;
    maxUrlLength?: number;
  } = {},
  envSource: Record<string, string | undefined> = process.env,
): {
  freshnessWindowHours: number;
  maxFutureSkewMinutes: number;
  maxArticlesPerDigest: number;
  maxTitleLength: number;
  maxUrlLength: number;
} {
  const envHours = parseEnvNumber(envSource.DEN_FEED_FRESHNESS_VALIDATION_SLA_HOURS);
  const freshnessWindowHours =
    typeof overrides.freshnessWindowHours === "number" &&
    Number.isFinite(overrides.freshnessWindowHours) &&
    overrides.freshnessWindowHours > 0
      ? overrides.freshnessWindowHours
      : Number.isFinite(envHours) && envHours > 0
        ? envHours
        : FRESHNESS_SLA_INPUT_VALIDATION_DEFAULTS.freshnessWindowHours;

  const envSkew = parseEnvNumber(envSource.DEN_FEED_FRESHNESS_VALIDATION_MAX_FUTURE_SKEW_MINUTES);
  const maxFutureSkewMinutes =
    typeof overrides.maxFutureSkewMinutes === "number" &&
    Number.isFinite(overrides.maxFutureSkewMinutes) &&
    overrides.maxFutureSkewMinutes >= 0
      ? overrides.maxFutureSkewMinutes
      : Number.isFinite(envSkew) && envSkew >= 0
        ? envSkew
        : FRESHNESS_SLA_INPUT_VALIDATION_DEFAULTS.maxFutureSkewMinutes;

  const envMaxArticles = parseEnvNumber(envSource.DEN_FEED_FRESHNESS_VALIDATION_MAX_ARTICLES_PER_DIGEST);
  const maxArticlesPerDigest =
    typeof overrides.maxArticlesPerDigest === "number" &&
    Number.isFinite(overrides.maxArticlesPerDigest) &&
    overrides.maxArticlesPerDigest >= 1
      ? Math.floor(overrides.maxArticlesPerDigest)
      : Number.isFinite(envMaxArticles) && envMaxArticles >= 1
        ? Math.floor(envMaxArticles)
        : FRESHNESS_SLA_INPUT_VALIDATION_DEFAULTS.maxArticlesPerDigest;

  const envMaxTitle = parseEnvNumber(envSource.DEN_FEED_FRESHNESS_VALIDATION_MAX_TITLE_LENGTH);
  const maxTitleLength =
    typeof overrides.maxTitleLength === "number" &&
    Number.isFinite(overrides.maxTitleLength) &&
    overrides.maxTitleLength >= 1
      ? Math.floor(overrides.maxTitleLength)
      : Number.isFinite(envMaxTitle) && envMaxTitle >= 1
        ? Math.floor(envMaxTitle)
        : FRESHNESS_SLA_INPUT_VALIDATION_DEFAULTS.maxTitleLength;

  const envMaxUrl = parseEnvNumber(envSource.DEN_FEED_FRESHNESS_VALIDATION_MAX_URL_LENGTH);
  const maxUrlLength =
    typeof overrides.maxUrlLength === "number" &&
    Number.isFinite(overrides.maxUrlLength) &&
    overrides.maxUrlLength >= 16
      ? Math.floor(overrides.maxUrlLength)
      : Number.isFinite(envMaxUrl) && envMaxUrl >= 16
        ? Math.floor(envMaxUrl)
        : FRESHNESS_SLA_INPUT_VALIDATION_DEFAULTS.maxUrlLength;

  return {
    freshnessWindowHours,
    maxFutureSkewMinutes,
    maxArticlesPerDigest,
    maxTitleLength,
    maxUrlLength,
  };
}

function hasForbiddenOwnKey(obj: Record<string, unknown>): string | null {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return key;
  }
  return null;
}

function isBlockedPrivateOrLoopbackHost(rawHostname: string): boolean {
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!hostname) return true;
  if (
    hostname === "localhost" || // 12f-allow: SSRF loopback hostname rejection
    hostname.endsWith(".localhost") || // 12f-allow: SSRF loopback hostname rejection
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    return true;
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map((part) => Number(part));
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  if (hostname.includes(":")) {
    const normalizedV6 = hostname.split("%")[0];
    if (normalizedV6 === "::1" || normalizedV6 === "::") return true;
    const firstHextet = normalizedV6.split(":")[0] || "";
    if (/^f[cd]/i.test(firstHextet) || /^fe[89ab]/i.test(firstHextet)) return true;
  }

  return false;
}

export function validateFreshnessSourceUrl(
  rawUrl: unknown,
  options: { maxUrlLength?: number } = {},
): string {
  const maxUrlLength = options.maxUrlLength ?? FRESHNESS_SLA_INPUT_VALIDATION_DEFAULTS.maxUrlLength;
  if (typeof rawUrl !== "string") {
    throw new FeedFreshnessSlaInputValidationError("INVALID_SOURCE_URL", "sourceUrl must be a string.");
  }
  if (CONTROL_CHAR_REGEX.test(rawUrl)) {
    throw new FeedFreshnessSlaInputValidationError(
      "INVALID_SOURCE_URL",
      "sourceUrl must not contain control characters.",
    );
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > maxUrlLength) {
    throw new FeedFreshnessSlaInputValidationError(
      "INVALID_SOURCE_URL",
      `sourceUrl must be between 1 and ${maxUrlLength} characters.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new FeedFreshnessSlaInputValidationError(
      "INVALID_SOURCE_URL",
      `Malformed sourceUrl '${trimmed}'.`,
    );
  }
  if (parsed.protocol.toLowerCase() !== "https:") {
    throw new FeedFreshnessSlaInputValidationError(
      "INVALID_SOURCE_URL",
      `sourceUrl protocol '${parsed.protocol}' must be https:.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new FeedFreshnessSlaInputValidationError(
      "INVALID_SOURCE_URL",
      "sourceUrl must not contain embedded credentials.",
    );
  }
  if (isBlockedPrivateOrLoopbackHost(parsed.hostname)) {
    throw new FeedFreshnessSlaInputValidationError(
      "INVALID_SOURCE_URL",
      `sourceUrl host '${parsed.hostname}' is blocked by SSRF/private-network policy.`,
    );
  }
  return trimmed;
}

export function createInMemoryFreshnessSlaInputValidationPorts() {
  const selected: ValidatedFreshnessArticle[] = [];
  const telemetry: ValidatedStaleSuppressionTelemetryRecord[] = [];
  const audits: FreshnessInputValidationAuditRecord[] = [];
  const events: FreshnessSlaInputValidationOutboxEvent[] = [];

  const store: FreshnessSlaInputValidationStorePort = {
    async commitSelectedArticles(articles) {
      for (const article of articles) {
        selected.push(structuredClone(article));
      }
    },
    async listSelectedArticles() {
      return selected.map((article) => structuredClone(article));
    },
    async saveSuppressionTelemetry(record) {
      telemetry.push(structuredClone(record));
    },
    async listSuppressionTelemetry() {
      return telemetry.map((item) => structuredClone(item));
    },
    async saveAuditRecord(record) {
      audits.push(structuredClone(record));
    },
    async listAuditRecords() {
      return audits.map((item) => structuredClone(item));
    },
  };

  const outbox: FreshnessSlaInputValidationOutboxPort = {
    async append(event) {
      if (events.length >= FRESHNESS_SLA_INPUT_VALIDATION_DEFAULTS.maxOutboxEvents) {
        events.shift();
      }
      events.push(structuredClone(event));
    },
  };

  return {
    store,
    outbox,
    outboxEvents: () => events.map((event) => structuredClone(event)),
  };
}

export class EvNewsFeedFreshnessSlaInputValidationGuardService {
  private readonly freshnessWindowMs: number;
  private readonly maxFutureSkewMs: number;
  private readonly slaWindowMinutes: number;
  private readonly maxArticlesPerDigest: number;
  private readonly maxTitleLength: number;
  private readonly maxUrlLength: number;

  constructor(
    private readonly store: FreshnessSlaInputValidationStorePort,
    private readonly outbox: FreshnessSlaInputValidationOutboxPort,
    private readonly options: {
      freshnessWindowHours?: number;
      maxFutureSkewMinutes?: number;
      maxArticlesPerDigest?: number;
      maxTitleLength?: number;
      maxUrlLength?: number;
      now?: () => Date;
      envSource?: Record<string, string | undefined>;
    } = {},
  ) {
    const cfg = parseFreshnessSlaInputValidationConfig(
      {
        freshnessWindowHours: options.freshnessWindowHours,
        maxFutureSkewMinutes: options.maxFutureSkewMinutes,
        maxArticlesPerDigest: options.maxArticlesPerDigest,
        maxTitleLength: options.maxTitleLength,
        maxUrlLength: options.maxUrlLength,
      },
      options.envSource,
    );
    this.freshnessWindowMs = cfg.freshnessWindowHours * 60 * 60 * 1000;
    this.maxFutureSkewMs = cfg.maxFutureSkewMinutes * 60 * 1000;
    this.slaWindowMinutes = Math.round(cfg.freshnessWindowHours * 60);
    this.maxArticlesPerDigest = cfg.maxArticlesPerDigest;
    this.maxTitleLength = cfg.maxTitleLength;
    this.maxUrlLength = cfg.maxUrlLength;
  }

  private currentDate(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private validateAndEvaluateArticle(
    rawArticle: unknown,
    nowMs: number,
  ):
    | { ok: true; value: ValidatedFreshnessArticle }
    | {
        ok: false;
        articleId: string;
        sourceUrl: string;
        publishedAt: string | null;
        ageMinutes: number | null;
        code: FeedFreshnessInputValidationErrorCode;
        message: string;
      } {
    if (typeof rawArticle !== "object" || rawArticle === null || Array.isArray(rawArticle)) {
      return {
        ok: false,
        articleId: "unknown-article",
        sourceUrl: "",
        publishedAt: null,
        ageMinutes: null,
        code: "MALFORMED_PAYLOAD",
        message: "Article entry must be a plain JSON object.",
      };
    }

    const rec = rawArticle as Record<string, unknown>;
    const forbidden = hasForbiddenOwnKey(rec);
    if (forbidden) {
      return {
        ok: false,
        articleId: "unknown-article",
        sourceUrl: "",
        publishedAt: null,
        ageMinutes: null,
        code: "MALFORMED_PAYLOAD",
        message: `Article entry contains forbidden key '${forbidden}'.`,
      };
    }

    const rawArticleId = typeof rec.articleId === "string" ? rec.articleId.trim() : "";
    const rawSourceUrl = typeof rec.sourceUrl === "string" ? rec.sourceUrl : "";
    const rawPublishedAt = typeof rec.publishedAt === "string" ? rec.publishedAt.trim() : "";

    if (!rawArticleId || CONTROL_CHAR_REGEX.test(rawArticleId) || !SAFE_ID_REGEX.test(rawArticleId)) {
      return {
        ok: false,
        articleId: rawArticleId || "unknown-article",
        sourceUrl: rawSourceUrl,
        publishedAt: rawPublishedAt || null,
        ageMinutes: null,
        code: "INVALID_ARTICLE_ID",
        message: "articleId must be a safe non-empty identifier.",
      };
    }

    const rawTitle = typeof rec.title === "string" ? rec.title : "";
    const trimmedTitle = rawTitle.trim();
    if (
      !trimmedTitle ||
      trimmedTitle.length > this.maxTitleLength ||
      CONTROL_CHAR_REGEX.test(rawTitle) ||
      UNSAFE_MARKUP_REGEX.test(trimmedTitle)
    ) {
      return {
        ok: false,
        articleId: rawArticleId,
        sourceUrl: rawSourceUrl,
        publishedAt: rawPublishedAt || null,
        ageMinutes: null,
        code: "INVALID_TITLE",
        message: `title must be plain text between 1 and ${this.maxTitleLength} chars with no control chars or executable markup.`,
      };
    }

    let safeUrl: string;
    try {
      safeUrl = validateFreshnessSourceUrl(rec.sourceUrl, { maxUrlLength: this.maxUrlLength });
    } catch (err) {
      return {
        ok: false,
        articleId: rawArticleId,
        sourceUrl: rawSourceUrl,
        publishedAt: rawPublishedAt || null,
        ageMinutes: null,
        code: "INVALID_SOURCE_URL",
        message: err instanceof Error ? err.message : "Invalid sourceUrl.",
      };
    }

    if (!rawPublishedAt) {
      return {
        ok: false,
        articleId: rawArticleId,
        sourceUrl: safeUrl,
        publishedAt: null,
        ageMinutes: null,
        code: "MISSING_TIMESTAMP",
        message: `Article '${rawArticleId}' is missing publishedAt timestamp.`,
      };
    }

    const parsedMs = Date.parse(rawPublishedAt);
    if (!Number.isFinite(parsedMs)) {
      return {
        ok: false,
        articleId: rawArticleId,
        sourceUrl: safeUrl,
        publishedAt: rawPublishedAt,
        ageMinutes: null,
        code: "INVALID_TIMESTAMP",
        message: `Article '${rawArticleId}' has invalid publishedAt timestamp '${rawPublishedAt}'.`,
      };
    }

    const ageMs = nowMs - parsedMs;
    const ageMinutes = Math.round(ageMs / 60_000);
    if (parsedMs > nowMs + this.maxFutureSkewMs) {
      return {
        ok: false,
        articleId: rawArticleId,
        sourceUrl: safeUrl,
        publishedAt: rawPublishedAt,
        ageMinutes,
        code: "FUTURE_TIMESTAMP",
        message: `Article '${rawArticleId}' timestamp '${rawPublishedAt}' exceeds allowed future skew.`,
      };
    }

    if (ageMs > this.freshnessWindowMs) {
      return {
        ok: false,
        articleId: rawArticleId,
        sourceUrl: safeUrl,
        publishedAt: rawPublishedAt,
        ageMinutes,
        code: "STALE_ARTICLE",
        message: `Article '${rawArticleId}' exceeds freshness SLA (${ageMinutes}m > ${this.slaWindowMinutes}m).`,
      };
    }

    return {
      ok: true,
      value: {
        articleId: rawArticleId,
        title: trimmedTitle,
        sourceUrl: safeUrl,
        publishedAt: new Date(parsedMs).toISOString(),
      },
    };
  }

  private async recordSuppression(params: {
    digestId: string;
    articleId: string;
    sourceUrl: string;
    publishedAt: string | null;
    ageMinutes: number | null;
    reason: FeedFreshnessInputValidationErrorCode;
    actorRole: string;
    nowIso: string;
  }): Promise<ValidatedStaleSuppressionTelemetryRecord> {
    const safeArticleId = params.articleId || "unknown-article";
    const record: ValidatedStaleSuppressionTelemetryRecord = {
      id: crypto.randomUUID(),
      digestId: params.digestId,
      articleId: safeArticleId,
      sourceUrl: params.sourceUrl,
      publishedAt: params.publishedAt,
      ageMinutes: params.ageMinutes,
      slaWindowMinutes: this.slaWindowMinutes,
      reason: params.reason,
      actorRole: params.actorRole,
      suppressedAt: params.nowIso,
    };
    await this.store.saveSuppressionTelemetry(record);
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/freshness-sla-input-validation-guard",
      type: "den.news.article.stale_suppressed.v1",
      subject: `${params.digestId}:${safeArticleId}`,
      time: params.nowIso,
      datacontenttype: "application/json",
      data: {
        digestId: params.digestId,
        articleId: safeArticleId,
        sourceUrl: params.sourceUrl,
        publishedAt: params.publishedAt,
        ageMinutes: params.ageMinutes,
        slaWindowMinutes: this.slaWindowMinutes,
        reason: params.reason,
        actorRole: params.actorRole,
      },
    });
    return record;
  }

  private parseDigestEnvelope(rawPayload: unknown): {
    digestId: string;
    actorRole: string;
    articles: unknown[];
  } {
    if (typeof rawPayload !== "object" || rawPayload === null || Array.isArray(rawPayload)) {
      throw new FeedFreshnessSlaInputValidationError(
        "MALFORMED_PAYLOAD",
        "Digest payload must be a plain JSON object.",
      );
    }
    const rec = rawPayload as Record<string, unknown>;
    const forbidden = hasForbiddenOwnKey(rec);
    if (forbidden) {
      throw new FeedFreshnessSlaInputValidationError(
        "MALFORMED_PAYLOAD",
        `Digest payload contains forbidden key '${forbidden}'.`,
      );
    }

    const rawDigestId = typeof rec.digestId === "string" ? rec.digestId.trim() : "";
    if (!rawDigestId || CONTROL_CHAR_REGEX.test(rawDigestId) || !SAFE_ID_REGEX.test(rawDigestId)) {
      throw new FeedFreshnessSlaInputValidationError(
        "INVALID_DIGEST_ID",
        "digestId must be a safe non-empty identifier.",
      );
    }

    if (!Array.isArray(rec.articles)) {
      throw new FeedFreshnessSlaInputValidationError(
        "MALFORMED_PAYLOAD",
        "Digest payload must include an articles array.",
        rawDigestId,
      );
    }

    const actorRole =
      typeof rec.actorRole === "string" && rec.actorRole.trim()
        ? rec.actorRole.trim()
        : "ingestion-worker";

    return { digestId: rawDigestId, actorRole, articles: rec.articles };
  }

  async validateAndSelectFreshDigest(rawPayload: unknown): Promise<ValidatedFreshDigestResult> {
    const now = this.currentDate();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    const { digestId, actorRole, articles } = this.parseDigestEnvelope(rawPayload);

    if (articles.length === 0) {
      throw new FeedFreshnessSlaInputValidationError(
        "EMPTY_DIGEST",
        "Digest must include at least one article.",
        digestId,
      );
    }
    if (articles.length > this.maxArticlesPerDigest) {
      throw new FeedFreshnessSlaInputValidationError(
        "DIGEST_TOO_LARGE",
        `Digest article count (${articles.length}) exceeds limit (${this.maxArticlesPerDigest}).`,
        digestId,
      );
    }

    const validatedArticles: ValidatedFreshnessArticle[] = [];
    const seenIds = new Set<string>();
    for (const rawArticle of articles) {
      const check = this.validateAndEvaluateArticle(rawArticle, nowMs);
      if (!check.ok) {
        await this.recordSuppression({
          digestId,
          articleId: check.articleId,
          sourceUrl: check.sourceUrl,
          publishedAt: check.publishedAt,
          ageMinutes: check.ageMinutes,
          reason: check.code,
          actorRole,
          nowIso,
        });
        await this.store.saveAuditRecord({
          id: crypto.randomUUID(),
          digestId,
          outcome: "REJECTED",
          articleCount: articles.length,
          reason: check.code,
          actorRole,
          recordedAt: nowIso,
        });
        throw new FeedFreshnessSlaInputValidationError(check.code, check.message, check.articleId);
      }
      if (seenIds.has(check.value.articleId)) {
        await this.recordSuppression({
          digestId,
          articleId: check.value.articleId,
          sourceUrl: check.value.sourceUrl,
          publishedAt: check.value.publishedAt,
          ageMinutes: null,
          reason: "DUPLICATE_ARTICLE_ID",
          actorRole,
          nowIso,
        });
        await this.store.saveAuditRecord({
          id: crypto.randomUUID(),
          digestId,
          outcome: "REJECTED",
          articleCount: articles.length,
          reason: "DUPLICATE_ARTICLE_ID",
          actorRole,
          recordedAt: nowIso,
        });
        throw new FeedFreshnessSlaInputValidationError(
          "DUPLICATE_ARTICLE_ID",
          `Duplicate articleId '${check.value.articleId}' in digest '${digestId}'.`,
          check.value.articleId,
        );
      }
      seenIds.add(check.value.articleId);
      validatedArticles.push(check.value);
    }

    const selectedArticleIds = validatedArticles.map((article) => article.articleId);
    const digestFingerprint = crypto
      .createHash("sha256")
      .update(JSON.stringify({ digestId, articles: validatedArticles }))
      .digest("hex");

    await this.store.commitSelectedArticles(validatedArticles);
    await this.store.saveAuditRecord({
      id: crypto.randomUUID(),
      digestId,
      outcome: "ACCEPTED",
      articleCount: validatedArticles.length,
      actorRole,
      recordedAt: nowIso,
    });
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/freshness-sla-input-validation-guard",
      type: "den.news.freshness_sla.input_validated.v1",
      subject: digestId,
      time: nowIso,
      datacontenttype: "application/json",
      data: {
        digestId,
        selectedCount: validatedArticles.length,
        slaWindowMinutes: this.slaWindowMinutes,
        digestFingerprint,
        actorRole,
      },
    });

    return {
      digestId,
      selectedCount: validatedArticles.length,
      selectedArticleIds,
      digestFingerprint,
      evaluatedAt: nowIso,
    };
  }

  async filterValidatedFreshArticles(rawPayload: unknown): Promise<ValidatedFilterFreshResult> {
    const now = this.currentDate();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    const { digestId, actorRole, articles } = this.parseDigestEnvelope(rawPayload);
    const fresh: ValidatedFreshnessArticle[] = [];
    const suppressed: ValidatedStaleSuppressionTelemetryRecord[] = [];
    const seenIds = new Set<string>();

    for (const rawArticle of articles) {
      const check = this.validateAndEvaluateArticle(rawArticle, nowMs);
      if (!check.ok) {
        const record = await this.recordSuppression({
          digestId,
          articleId: check.articleId,
          sourceUrl: check.sourceUrl,
          publishedAt: check.publishedAt,
          ageMinutes: check.ageMinutes,
          reason: check.code,
          actorRole,
          nowIso,
        });
        suppressed.push(record);
        continue;
      }
      if (seenIds.has(check.value.articleId)) {
        const record = await this.recordSuppression({
          digestId,
          articleId: check.value.articleId,
          sourceUrl: check.value.sourceUrl,
          publishedAt: check.value.publishedAt,
          ageMinutes: null,
          reason: "DUPLICATE_ARTICLE_ID",
          actorRole,
          nowIso,
        });
        suppressed.push(record);
        continue;
      }
      seenIds.add(check.value.articleId);
      fresh.push(structuredClone(check.value));
    }

    return { digestId, fresh, suppressed };
  }
}
