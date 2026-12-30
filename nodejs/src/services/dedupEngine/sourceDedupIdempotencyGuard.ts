import crypto from "node:crypto";

export const SOURCE_DEDUP_IDEMPOTENCY_DEFAULTS = {
  idempotencyTtlSeconds: 86_400,
  maxOutboxEvents: 512,
} as const;

export type SourceDedupIdempotencyErrorCode =
  | "MISSING_IDEMPOTENCY_KEY"
  | "IDEMPOTENCY_KEY_CONFLICT"
  | "EMPTY_DIGEST"
  | "MALFORMED_SOURCE_URL"
  | "UNVERIFIED_SOURCE_URL"
  | "DUPLICATE_SOURCE_URL";

export class SourceDedupIdempotencyError extends Error {
  constructor(
    public readonly code: SourceDedupIdempotencyErrorCode,
    message: string,
    public readonly articleId?: string,
    public readonly sourceUrl?: string,
  ) {
    super(message);
    this.name = "SourceDedupIdempotencyError";
  }
}

export type IdempotentDigestArticleCandidate = {
  articleId: string;
  title: string;
  sourceUrl: string;
};

export type IdempotentDigestPublishRequest = {
  idempotencyKey: string;
  digestId: string;
  articles: IdempotentDigestArticleCandidate[];
};

export type IdempotentDigestPublishResult = {
  idempotencyKey: string;
  digestId: string;
  payloadHash: string;
  publishedCount: number;
  canonicalUrls: string[];
  publishedAt: string;
  replayed: boolean;
};

export type StoredIdempotencyRecord = {
  idempotencyKey: string;
  payloadHash: string;
  result: Omit<IdempotentDigestPublishResult, "replayed">;
  createdAt: string;
  expiresAt: string;
};

export type IdempotentQuarantinedCitationRecord = {
  id: string;
  idempotencyKey: string;
  digestId: string;
  articleId: string;
  sourceUrl: string;
  canonicalUrl: string | null;
  reason: SourceDedupIdempotencyErrorCode;
  quarantinedAt: string;
};

export type IdempotentDigestAuditRecord = {
  id: string;
  idempotencyKey: string;
  digestId: string;
  outcome: "PUBLISHED" | "REPLAYED" | "REJECTED";
  articleCount: number;
  reason?: SourceDedupIdempotencyErrorCode;
  recordedAt: string;
};

export type SourceDedupIdempotencyOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/dedup-engine/source-dedup-idempotency-guard";
  type: "den.news.digest.verified.v1" | "den.news.source.quarantined.v1";
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};

export interface SourceDedupIdempotencyStorePort {
  getIdempotencyRecord(idempotencyKey: string): Promise<StoredIdempotencyRecord | null>;
  saveIdempotencyRecord(record: StoredIdempotencyRecord): Promise<void>;
  deleteIdempotencyRecord(idempotencyKey: string): Promise<void>;
  hasPublishedUrl(canonicalUrl: string): Promise<boolean>;
  commitPublishedUrls(canonicalUrls: string[]): Promise<void>;
  listPublishedUrls(): Promise<string[]>;
  saveQuarantinedCitation(record: IdempotentQuarantinedCitationRecord): Promise<void>;
  listQuarantinedCitations(): Promise<IdempotentQuarantinedCitationRecord[]>;
  saveAuditRecord(record: IdempotentDigestAuditRecord): Promise<void>;
  listAuditRecords(): Promise<IdempotentDigestAuditRecord[]>;
}

export interface SourceDedupIdempotencyOutboxPort {
  append(event: SourceDedupIdempotencyOutboxEvent): Promise<void>;
}

const TRACKING_PARAM_PREFIXES = ["utm_"];
const TRACKING_PARAM_EXACT = new Set(["fbclid", "gclid", "mc_cid", "mc_eid"]);
const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /\.localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^0\./,
  /^127\./,
  /^10\./,
  /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^192\.168\./,
  /^169\.254\./,
  /^172\.(?:1[6-9]|2\d|3[01])\./,
  /^\[::1?\]$/,
  /^\[fe[89ab][0-9a-f]:/i,
  /^\[f[cd][0-9a-f]{2}:/i,
  /^\[::ffff:/i,
];

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.+$/, "");
}

function normalizeIdempotencyKey(key: string): string {
  return String(key || "").trim().toLowerCase();
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

export function parseIdempotencyGuardConfig(
  overrides: {
    verifiedDomains?: string[];
    allowHttp?: boolean;
    idempotencyTtlSeconds?: number;
  } = {},
  envSource: Record<string, string | undefined> = process.env,
): {
  verifiedDomains: string[];
  allowHttp: boolean;
  idempotencyTtlSeconds: number;
} {
  const verifiedDomains = Array.isArray(overrides.verifiedDomains)
    ? overrides.verifiedDomains.map((d) => normalizeHostname(d)).filter(Boolean)
    : String(envSource.DEN_VERIFIED_SOURCE_DOMAINS_CSV || "")
        .split(",")
        .map((d) => normalizeHostname(d))
        .filter(Boolean);

  const allowHttp =
    overrides.allowHttp ??
    String(envSource.DEN_DEDUP_ALLOW_HTTP || "").trim().toLowerCase() === "true";

  const idempotencyTtlSeconds =
    typeof overrides.idempotencyTtlSeconds === "number" &&
    Number.isFinite(overrides.idempotencyTtlSeconds) &&
    overrides.idempotencyTtlSeconds >= 1
      ? Math.floor(overrides.idempotencyTtlSeconds)
      : parsePositiveIntEnv(
          envSource.DEN_DEDUP_IDEMPOTENCY_TTL_SECONDS,
          SOURCE_DEDUP_IDEMPOTENCY_DEFAULTS.idempotencyTtlSeconds,
        );

  return { verifiedDomains, allowHttp, idempotencyTtlSeconds };
}

export function canonicalizeIdempotentSourceUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || "").trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SourceDedupIdempotencyError(
      "MALFORMED_SOURCE_URL",
      `Malformed source URL: ${trimmed}`,
      undefined,
      trimmed,
    );
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "https:" && protocol !== "http:") {
    throw new SourceDedupIdempotencyError(
      "MALFORMED_SOURCE_URL",
      `Unsupported URL scheme: ${protocol}`,
      undefined,
      trimmed,
    );
  }

  if (parsed.username || parsed.password) {
    throw new SourceDedupIdempotencyError(
      "MALFORMED_SOURCE_URL",
      "Embedded credentials are not permitted in source URLs",
      undefined,
      trimmed,
    );
  }

  const host = normalizeHostname(parsed.hostname);
  if (!host) {
    throw new SourceDedupIdempotencyError(
      "MALFORMED_SOURCE_URL",
      `Missing hostname in source URL: ${trimmed}`,
      undefined,
      trimmed,
    );
  }

  parsed.hash = "";
  const keptParams = new URLSearchParams();
  for (const [key, value] of parsed.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    const isTracking =
      TRACKING_PARAM_EXACT.has(lowerKey) ||
      TRACKING_PARAM_PREFIXES.some((prefix) => lowerKey.startsWith(prefix));
    if (!isTracking) {
      keptParams.append(key, value);
    }
  }
  keptParams.sort();
  const queryString = keptParams.toString();
  const normalizedPath = parsed.pathname.replace(/\/+$/, "") || "";
  const port = parsed.port ? `:${parsed.port}` : "";
  return `${protocol}//${host}${port}${normalizedPath}${queryString ? `?${queryString}` : ""}`;
}

export function computeDigestPayloadHash(digestId: string, canonicalUrls: string[]): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ digestId: digestId.trim(), canonicalUrls }))
    .digest("hex");
}

function isHostVerified(host: string, verifiedDomains: string[]): boolean {
  const normalized = normalizeHostname(host);
  if (!normalized || PRIVATE_HOST_PATTERNS.some((pat) => pat.test(normalized))) {
    return false;
  }
  if (verifiedDomains.length === 0) {
    return true;
  }
  return verifiedDomains.some((domain) => normalized === domain || normalized.endsWith(`.${domain}`));
}

export function createInMemorySourceDedupIdempotencyPorts() {
  const idempotencyRecords = new Map<string, StoredIdempotencyRecord>();
  const published = new Set<string>();
  const quarantined: IdempotentQuarantinedCitationRecord[] = [];
  const audits: IdempotentDigestAuditRecord[] = [];
  const events: SourceDedupIdempotencyOutboxEvent[] = [];

  const store: SourceDedupIdempotencyStorePort = {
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
    async hasPublishedUrl(canonicalUrl) {
      return published.has(canonicalUrl);
    },
    async commitPublishedUrls(canonicalUrls) {
      for (const url of canonicalUrls) {
        published.add(url);
      }
    },
    async listPublishedUrls() {
      return [...published];
    },
    async saveQuarantinedCitation(record) {
      quarantined.push(structuredClone(record));
    },
    async listQuarantinedCitations() {
      return quarantined.map((r) => structuredClone(r));
    },
    async saveAuditRecord(record) {
      audits.push(structuredClone(record));
    },
    async listAuditRecords() {
      return audits.map((a) => structuredClone(a));
    },
  };

  const outbox: SourceDedupIdempotencyOutboxPort = {
    async append(event) {
      if (events.length >= SOURCE_DEDUP_IDEMPOTENCY_DEFAULTS.maxOutboxEvents) {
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

export class EvNewsSourceDedupIdempotencyGuardService {
  private readonly verifiedDomains: string[];
  private readonly allowHttp: boolean;
  private readonly idempotencyTtlMs: number;

  constructor(
    private readonly store: SourceDedupIdempotencyStorePort,
    private readonly outbox: SourceDedupIdempotencyOutboxPort,
    private readonly options: {
      verifiedDomains?: string[];
      allowHttp?: boolean;
      idempotencyTtlSeconds?: number;
      now?: () => Date;
      envSource?: Record<string, string | undefined>;
    } = {},
  ) {
    const cfg = parseIdempotencyGuardConfig(
      {
        verifiedDomains: options.verifiedDomains,
        allowHttp: options.allowHttp,
        idempotencyTtlSeconds: options.idempotencyTtlSeconds,
      },
      options.envSource,
    );
    this.verifiedDomains = cfg.verifiedDomains;
    this.allowHttp = cfg.allowHttp;
    this.idempotencyTtlMs = cfg.idempotencyTtlSeconds * 1000;
  }

  private currentDate(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private async rejectAndQuarantine(
    idempotencyKey: string,
    digestId: string,
    article: IdempotentDigestArticleCandidate,
    canonicalUrl: string | null,
    reason: SourceDedupIdempotencyErrorCode,
    message: string,
    articleCount: number,
  ): Promise<never> {
    const now = this.currentDate();
    const articleId = String(article.articleId || "").trim() || "unknown-article";
    await this.store.saveQuarantinedCitation({
      id: crypto.randomUUID(),
      idempotencyKey,
      digestId,
      articleId,
      sourceUrl: article.sourceUrl,
      canonicalUrl,
      reason,
      quarantinedAt: now.toISOString(),
    });
    await this.store.saveAuditRecord({
      id: crypto.randomUUID(),
      idempotencyKey,
      digestId,
      outcome: "REJECTED",
      articleCount,
      reason,
      recordedAt: now.toISOString(),
    });
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/dedup-engine/source-dedup-idempotency-guard",
      type: "den.news.source.quarantined.v1",
      subject: `${digestId}:${articleId}`,
      time: now.toISOString(),
      datacontenttype: "application/json",
      data: {
        idempotencyKey,
        digestId,
        articleId,
        sourceUrl: article.sourceUrl,
        canonicalUrl,
        reason,
      },
    });
    throw new SourceDedupIdempotencyError(reason, message, articleId, article.sourceUrl);
  }

  async publishDigestIdempotently(
    request: IdempotentDigestPublishRequest,
  ): Promise<IdempotentDigestPublishResult> {
    const idempotencyKey = normalizeIdempotencyKey(request.idempotencyKey);
    if (!idempotencyKey) {
      throw new SourceDedupIdempotencyError(
        "MISSING_IDEMPOTENCY_KEY",
        "Request must include a non-empty idempotencyKey.",
      );
    }

    const digestId = String(request.digestId || "").trim();
    if (!digestId || !Array.isArray(request.articles) || request.articles.length === 0) {
      throw new SourceDedupIdempotencyError(
        "EMPTY_DIGEST",
        "Digest must include a digestId and at least one article.",
      );
    }

    const now = this.currentDate();
    const nowMs = now.getTime();

    // Phase 1: Validate syntax, SSRF/domain policy, and compute canonical URLs before any mutation
    const batchCanonicalUrls: string[] = [];
    const seenInBatch = new Set<string>();

    for (const article of request.articles) {
      if (!String(article.articleId || "").trim()) {
        await this.rejectAndQuarantine(
          idempotencyKey,
          digestId,
          article,
          null,
          "MALFORMED_SOURCE_URL",
          "Article candidate must include a non-empty articleId",
          request.articles.length,
        );
      }

      let canonicalUrl: string;
      try {
        canonicalUrl = canonicalizeIdempotentSourceUrl(article.sourceUrl);
      } catch (err) {
        const reason =
          err instanceof SourceDedupIdempotencyError ? err.code : "MALFORMED_SOURCE_URL";
        await this.rejectAndQuarantine(
          idempotencyKey,
          digestId,
          article,
          null,
          reason,
          err instanceof Error ? err.message : "Malformed source URL",
          request.articles.length,
        );
        throw err;
      }

      const parsed = new URL(canonicalUrl);
      if (parsed.protocol === "http:" && !this.allowHttp) {
        await this.rejectAndQuarantine(
          idempotencyKey,
          digestId,
          article,
          canonicalUrl,
          "UNVERIFIED_SOURCE_URL",
          `HTTP scheme not allowed for source URL: ${canonicalUrl}`,
          request.articles.length,
        );
      }

      if (!isHostVerified(parsed.hostname, this.verifiedDomains)) {
        await this.rejectAndQuarantine(
          idempotencyKey,
          digestId,
          article,
          canonicalUrl,
          "UNVERIFIED_SOURCE_URL",
          `Source host '${parsed.hostname}' failed citation verification`,
          request.articles.length,
        );
      }

      if (seenInBatch.has(canonicalUrl)) {
        await this.rejectAndQuarantine(
          idempotencyKey,
          digestId,
          article,
          canonicalUrl,
          "DUPLICATE_SOURCE_URL",
          `Duplicate source URL detected in batch: ${canonicalUrl}`,
          request.articles.length,
        );
      }

      seenInBatch.add(canonicalUrl);
      batchCanonicalUrls.push(canonicalUrl);
    }

    // Phase 2: Check idempotency key before checking cross-digest published URLs
    const payloadHash = computeDigestPayloadHash(digestId, batchCanonicalUrls);
    const existing = await this.store.getIdempotencyRecord(idempotencyKey);
    if (existing) {
      const expiresMs = Date.parse(existing.expiresAt);
      if (Number.isFinite(expiresMs) && nowMs < expiresMs) {
        if (existing.payloadHash === payloadHash) {
          await this.store.saveAuditRecord({
            id: crypto.randomUUID(),
            idempotencyKey,
            digestId,
            outcome: "REPLAYED",
            articleCount: existing.result.publishedCount,
            recordedAt: now.toISOString(),
          });
          return {
            ...structuredClone(existing.result),
            replayed: true,
          };
        }

        await this.rejectAndQuarantine(
          idempotencyKey,
          digestId,
          request.articles[0],
          batchCanonicalUrls[0] ?? null,
          "IDEMPOTENCY_KEY_CONFLICT",
          `Idempotency key '${idempotencyKey}' was already used for a different payload`,
          request.articles.length,
        );
      }
      await this.store.deleteIdempotencyRecord(idempotencyKey);
    }

    // Phase 3: Reject any URL already published by another request
    for (let i = 0; i < batchCanonicalUrls.length; i += 1) {
      const canonicalUrl = batchCanonicalUrls[i];
      if (await this.store.hasPublishedUrl(canonicalUrl)) {
        await this.rejectAndQuarantine(
          idempotencyKey,
          digestId,
          request.articles[i],
          canonicalUrl,
          "DUPLICATE_SOURCE_URL",
          `Duplicate source URL already published: ${canonicalUrl}`,
          request.articles.length,
        );
      }
    }

    // Phase 4: Atomic commit + idempotency record + audit + CloudEvents outbox
    const publishedAt = now.toISOString();
    const baseResult: Omit<IdempotentDigestPublishResult, "replayed"> = {
      idempotencyKey,
      digestId,
      payloadHash,
      publishedCount: batchCanonicalUrls.length,
      canonicalUrls: batchCanonicalUrls,
      publishedAt,
    };

    await this.store.commitPublishedUrls(batchCanonicalUrls);
    await this.store.saveIdempotencyRecord({
      idempotencyKey,
      payloadHash,
      result: baseResult,
      createdAt: publishedAt,
      expiresAt: new Date(nowMs + this.idempotencyTtlMs).toISOString(),
    });
    await this.store.saveAuditRecord({
      id: crypto.randomUUID(),
      idempotencyKey,
      digestId,
      outcome: "PUBLISHED",
      articleCount: batchCanonicalUrls.length,
      recordedAt: publishedAt,
    });
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/dedup-engine/source-dedup-idempotency-guard",
      type: "den.news.digest.verified.v1",
      subject: digestId,
      time: publishedAt,
      datacontenttype: "application/json",
      data: {
        idempotencyKey,
        digestId,
        payloadHash,
        publishedCount: batchCanonicalUrls.length,
        canonicalUrls: batchCanonicalUrls,
      },
    });

    return {
      ...structuredClone(baseResult),
      replayed: false,
    };
  }
}
