import crypto from "node:crypto";

export type SourceDedupGuardErrorCode =
  | "MALFORMED_SOURCE_URL"
  | "UNVERIFIED_SOURCE_URL"
  | "DUPLICATE_SOURCE_URL"
  | "EMPTY_DIGEST";

export class SourceDedupGuardError extends Error {
  constructor(
    public readonly code: SourceDedupGuardErrorCode,
    message: string,
    public readonly articleId?: string,
    public readonly sourceUrl?: string,
  ) {
    super(message);
    this.name = "SourceDedupGuardError";
  }
}

export type DigestArticleCandidate = {
  articleId: string;
  title: string;
  sourceUrl: string;
};

export type DigestPublishRequest = {
  digestId: string;
  articles: DigestArticleCandidate[];
};

export type DigestPublishResult = {
  digestId: string;
  publishedCount: number;
  canonicalUrls: string[];
  publishedAt: string;
};

export type QuarantinedCitationRecord = {
  id: string;
  digestId: string;
  articleId: string;
  sourceUrl: string;
  canonicalUrl: string | null;
  reason: SourceDedupGuardErrorCode;
  quarantinedAt: string;
};

export type DigestAuditRecord = {
  id: string;
  digestId: string;
  outcome: "PUBLISHED" | "REJECTED";
  articleCount: number;
  reason?: SourceDedupGuardErrorCode;
  recordedAt: string;
};

export type SourceDedupGuardOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/dedup-engine/source-dedup-guard";
  type: "den.news.digest.verified.v1" | "den.news.source.quarantined.v1";
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};

export interface SourceDedupGuardStorePort {
  hasPublishedUrl(canonicalUrl: string): Promise<boolean>;
  commitPublishedUrls(canonicalUrls: string[]): Promise<void>;
  listPublishedUrls(): Promise<string[]>;
  saveQuarantinedCitation(record: QuarantinedCitationRecord): Promise<void>;
  listQuarantinedCitations(): Promise<QuarantinedCitationRecord[]>;
  saveAuditRecord(record: DigestAuditRecord): Promise<void>;
  listAuditRecords(): Promise<DigestAuditRecord[]>;
}

export interface SourceDedupGuardOutboxPort {
  append(event: SourceDedupGuardOutboxEvent): Promise<void>;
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

export function parseVerifiedDomains(
  override?: string[],
  envSource: Record<string, string | undefined> = process.env,
): string[] {
  if (Array.isArray(override)) {
    return override.map((d) => normalizeHostname(d)).filter(Boolean);
  }
  const raw = String(envSource.DEN_VERIFIED_SOURCE_DOMAINS_CSV || "").trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((d) => normalizeHostname(d))
    .filter(Boolean);
}

export function canonicalizeSourceUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || "").trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SourceDedupGuardError(
      "MALFORMED_SOURCE_URL",
      `Malformed source URL: ${trimmed}`,
      undefined,
      trimmed,
    );
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "https:" && protocol !== "http:") {
    throw new SourceDedupGuardError(
      "MALFORMED_SOURCE_URL",
      `Unsupported URL scheme: ${protocol}`,
      undefined,
      trimmed,
    );
  }

  if (parsed.username || parsed.password) {
    throw new SourceDedupGuardError(
      "MALFORMED_SOURCE_URL",
      "Embedded credentials are not permitted in source URLs",
      undefined,
      trimmed,
    );
  }

  const host = normalizeHostname(parsed.hostname);
  if (!host) {
    throw new SourceDedupGuardError(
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

export function createInMemorySourceDedupGuardPorts() {
  const published = new Set<string>();
  const quarantined: QuarantinedCitationRecord[] = [];
  const audits: DigestAuditRecord[] = [];
  const events: SourceDedupGuardOutboxEvent[] = [];

  const store: SourceDedupGuardStorePort = {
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
      return audits.map((r) => structuredClone(r));
    },
  };

  const outbox: SourceDedupGuardOutboxPort = {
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

export class EvNewsSourceDedupGuardService {
  private readonly verifiedDomains: string[];
  private readonly allowHttp: boolean;

  constructor(
    private readonly store: SourceDedupGuardStorePort,
    private readonly outbox: SourceDedupGuardOutboxPort,
    private readonly options: {
      verifiedDomains?: string[];
      allowHttp?: boolean;
      now?: () => Date;
      envSource?: Record<string, string | undefined>;
    } = {},
  ) {
    const envSource = options.envSource ?? process.env;
    this.verifiedDomains = parseVerifiedDomains(options.verifiedDomains, envSource);
    this.allowHttp =
      options.allowHttp ?? String(envSource.DEN_DEDUP_ALLOW_HTTP || "").trim().toLowerCase() === "true";
  }

  private currentDate(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private async rejectAndQuarantine(
    digestId: string,
    article: DigestArticleCandidate,
    canonicalUrl: string | null,
    reason: SourceDedupGuardErrorCode,
    message: string,
    articleCount: number,
  ): Promise<never> {
    const now = this.currentDate();
    const articleId = String(article.articleId || "").trim() || "unknown-article";
    await this.store.saveQuarantinedCitation({
      id: crypto.randomUUID(),
      digestId,
      articleId,
      sourceUrl: article.sourceUrl,
      canonicalUrl,
      reason,
      quarantinedAt: now.toISOString(),
    });
    await this.store.saveAuditRecord({
      id: crypto.randomUUID(),
      digestId,
      outcome: "REJECTED",
      articleCount,
      reason,
      recordedAt: now.toISOString(),
    });
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/dedup-engine/source-dedup-guard",
      type: "den.news.source.quarantined.v1",
      subject: `${digestId}:${articleId}`,
      time: now.toISOString(),
      datacontenttype: "application/json",
      data: {
        digestId,
        articleId,
        sourceUrl: article.sourceUrl,
        canonicalUrl,
        reason,
      },
    });
    throw new SourceDedupGuardError(reason, message, articleId, article.sourceUrl);
  }

  async publishVerifiedDigest(request: DigestPublishRequest): Promise<DigestPublishResult> {
    const digestId = String(request.digestId || "").trim();
    if (!digestId || !Array.isArray(request.articles) || request.articles.length === 0) {
      throw new SourceDedupGuardError("EMPTY_DIGEST", "Digest must include a digestId and at least one article.");
    }

    const batchCanonicalUrls: string[] = [];
    const seenInBatch = new Set<string>();

    // Phase 1: Validate every article before mutating any state (fail-closed, atomic)
    for (const article of request.articles) {
      if (!String(article.articleId || "").trim()) {
        await this.rejectAndQuarantine(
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
        canonicalUrl = canonicalizeSourceUrl(article.sourceUrl);
      } catch (err) {
        const reason = err instanceof SourceDedupGuardError ? err.code : "MALFORMED_SOURCE_URL";
        await this.rejectAndQuarantine(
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
          digestId,
          article,
          canonicalUrl,
          "UNVERIFIED_SOURCE_URL",
          `Source host '${parsed.hostname}' failed citation verification`,
          request.articles.length,
        );
      }

      if (seenInBatch.has(canonicalUrl) || (await this.store.hasPublishedUrl(canonicalUrl))) {
        await this.rejectAndQuarantine(
          digestId,
          article,
          canonicalUrl,
          "DUPLICATE_SOURCE_URL",
          `Duplicate source URL detected: ${canonicalUrl}`,
          request.articles.length,
        );
      }

      seenInBatch.add(canonicalUrl);
      batchCanonicalUrls.push(canonicalUrl);
    }

    // Phase 2: Atomic commit after full batch validation
    const now = this.currentDate();
    await this.store.commitPublishedUrls(batchCanonicalUrls);
    await this.store.saveAuditRecord({
      id: crypto.randomUUID(),
      digestId,
      outcome: "PUBLISHED",
      articleCount: batchCanonicalUrls.length,
      recordedAt: now.toISOString(),
    });
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/dedup-engine/source-dedup-guard",
      type: "den.news.digest.verified.v1",
      subject: digestId,
      time: now.toISOString(),
      datacontenttype: "application/json",
      data: {
        digestId,
        publishedCount: batchCanonicalUrls.length,
        canonicalUrls: batchCanonicalUrls,
      },
    });

    return {
      digestId,
      publishedCount: batchCanonicalUrls.length,
      canonicalUrls: batchCanonicalUrls,
      publishedAt: now.toISOString(),
    };
  }
}
