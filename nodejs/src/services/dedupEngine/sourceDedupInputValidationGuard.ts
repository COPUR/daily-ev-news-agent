import crypto from "node:crypto";

export const SOURCE_DEDUP_INPUT_VALIDATION_DEFAULTS = {
  verifiedDomains: [
    "electrek.co",
    "insideevs.com",
    "cleantechnica.com",
    "chargedevs.com",
    "greencarreports.com",
  ],
  allowHttp: false,
  maxTitleLength: 240,
  maxUrlLength: 2048,
  maxCitations: 12,
  maxOutboxEvents: 512,
} as const;

const TRACKING_QUERY_PARAMS = new Set([
  "fbclid",
  "gclid",
  "ref",
  "mc_cid",
  "mc_eid",
]);

const FORBIDDEN_OWN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_ARTICLE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const UNSAFE_MARKUP_REGEX = /<\s*\/?\s*(script|iframe|object|embed|svg|style)\b|javascript\s*:/i;

export type SourceDedupInputValidationErrorCode =
  | "MALFORMED_PAYLOAD"
  | "INVALID_ARTICLE_ID"
  | "INVALID_TITLE"
  | "INVALID_SOURCE_URL"
  | "UNVERIFIED_SOURCE_DOMAIN"
  | "INVALID_CITATIONS"
  | "UNVERIFIED_CITATION_DOMAIN"
  | "DUPLICATE_SOURCE_URL";

export class SourceDedupInputValidationError extends Error {
  constructor(
    public readonly code: SourceDedupInputValidationErrorCode,
    message: string,
    public readonly articleId?: string,
  ) {
    super(message);
    this.name = "SourceDedupInputValidationError";
  }
}

export type ValidatedSourceSubmission = {
  articleId: string;
  title: string;
  canonicalUrl: string;
  canonicalCitations: string[];
  actorRole: string;
  canonicalFingerprint: string;
};

export type ValidatedSourceSubmissionResult = {
  articleId: string;
  title: string;
  canonicalUrl: string;
  canonicalCitations: string[];
  verifiedCitationCount: number;
  canonicalFingerprint: string;
  admittedAt: string;
};

export type ValidatedAdmittedSource = {
  articleId: string;
  title: string;
  canonicalUrl: string;
  canonicalCitations: string[];
  canonicalFingerprint: string;
  actorRole: string;
  admittedAt: string;
};

export type QuarantinedInputRecord = {
  id: string;
  articleId: string;
  rawSourceUrl: string;
  canonicalUrl: string | null;
  reason: SourceDedupInputValidationErrorCode;
  actorRole: string;
  quarantinedAt: string;
};

export type InputValidationAuditRecord = {
  id: string;
  articleId: string;
  canonicalUrl: string | null;
  outcome: "ACCEPTED" | "QUARANTINED";
  reason?: SourceDedupInputValidationErrorCode;
  actorRole: string;
  recordedAt: string;
};

export type SourceDedupInputValidationOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/dedup-engine/source-dedup-input-validation-guard";
  type: "den.news.source.input_validated.v1" | "den.news.source.quarantined.v1";
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};

export interface SourceDedupInputValidationStorePort {
  findAdmittedByCanonicalUrl(canonicalUrl: string): Promise<ValidatedAdmittedSource | null>;
  saveAdmittedSource(source: ValidatedAdmittedSource): Promise<void>;
  listAdmittedSources(): Promise<ValidatedAdmittedSource[]>;
  saveQuarantinedRecord(record: QuarantinedInputRecord): Promise<void>;
  listQuarantinedRecords(): Promise<QuarantinedInputRecord[]>;
  saveAuditRecord(record: InputValidationAuditRecord): Promise<void>;
  listAuditRecords(): Promise<InputValidationAuditRecord[]>;
}

export interface SourceDedupInputValidationOutboxPort {
  append(event: SourceDedupInputValidationOutboxEvent): Promise<void>;
}

function parseEnvPositiveInt(raw: string | undefined): number {
  if (typeof raw !== "string") return Number.NaN;
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : Number.NaN;
}

function parseEnvBool(raw: string | undefined): boolean | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return undefined;
}

function normalizeDomainList(domains: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of domains) {
    const cleaned = String(raw || "")
      .trim()
      .toLowerCase()
      .replace(/\.+$/, "");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
  }
  return result;
}

export function parseSourceDedupInputValidationConfig(
  overrides: {
    verifiedDomains?: string[];
    allowHttp?: boolean;
    maxTitleLength?: number;
    maxUrlLength?: number;
    maxCitations?: number;
  } = {},
  envSource: Record<string, string | undefined> = process.env,
): {
  verifiedDomains: string[];
  allowHttp: boolean;
  maxTitleLength: number;
  maxUrlLength: number;
  maxCitations: number;
} {
  let verifiedDomains: string[];
  if (Array.isArray(overrides.verifiedDomains) && overrides.verifiedDomains.length > 0) {
    verifiedDomains = normalizeDomainList(overrides.verifiedDomains);
  } else {
    const rawCsv = String(envSource.DEN_DEDUP_VALIDATION_VERIFIED_DOMAINS_CSV || "").trim();
    const parsedCsv = rawCsv ? normalizeDomainList(rawCsv.split(",")) : [];
    verifiedDomains =
      parsedCsv.length > 0
        ? parsedCsv
        : [...SOURCE_DEDUP_INPUT_VALIDATION_DEFAULTS.verifiedDomains];
  }

  const envAllowHttp = parseEnvBool(envSource.DEN_DEDUP_VALIDATION_ALLOW_HTTP);
  const allowHttp =
    typeof overrides.allowHttp === "boolean"
      ? overrides.allowHttp
      : envAllowHttp !== undefined
        ? envAllowHttp
        : SOURCE_DEDUP_INPUT_VALIDATION_DEFAULTS.allowHttp;

  const envMaxTitle = parseEnvPositiveInt(envSource.DEN_DEDUP_VALIDATION_MAX_TITLE_LENGTH);
  const maxTitleLength =
    typeof overrides.maxTitleLength === "number" &&
    Number.isFinite(overrides.maxTitleLength) &&
    overrides.maxTitleLength >= 1
      ? Math.floor(overrides.maxTitleLength)
      : Number.isFinite(envMaxTitle)
        ? envMaxTitle
        : SOURCE_DEDUP_INPUT_VALIDATION_DEFAULTS.maxTitleLength;

  const envMaxUrl = parseEnvPositiveInt(envSource.DEN_DEDUP_VALIDATION_MAX_URL_LENGTH);
  const maxUrlLength =
    typeof overrides.maxUrlLength === "number" &&
    Number.isFinite(overrides.maxUrlLength) &&
    overrides.maxUrlLength >= 16
      ? Math.floor(overrides.maxUrlLength)
      : Number.isFinite(envMaxUrl) && envMaxUrl >= 16
        ? envMaxUrl
        : SOURCE_DEDUP_INPUT_VALIDATION_DEFAULTS.maxUrlLength;

  const envMaxCitations = parseEnvPositiveInt(envSource.DEN_DEDUP_VALIDATION_MAX_CITATIONS);
  const maxCitations =
    typeof overrides.maxCitations === "number" &&
    Number.isFinite(overrides.maxCitations) &&
    overrides.maxCitations >= 1
      ? Math.floor(overrides.maxCitations)
      : Number.isFinite(envMaxCitations)
        ? envMaxCitations
        : SOURCE_DEDUP_INPUT_VALIDATION_DEFAULTS.maxCitations;

  return { verifiedDomains, allowHttp, maxTitleLength, maxUrlLength, maxCitations };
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

export function canonicalizeValidatedSourceUrl(
  rawUrl: string,
  options: { allowHttp?: boolean; maxUrlLength?: number } = {},
): string {
  const maxUrlLength = options.maxUrlLength ?? SOURCE_DEDUP_INPUT_VALIDATION_DEFAULTS.maxUrlLength;
  if (typeof rawUrl !== "string") {
    throw new SourceDedupInputValidationError("INVALID_SOURCE_URL", "URL must be a string.");
  }
  if (CONTROL_CHAR_REGEX.test(rawUrl)) {
    throw new SourceDedupInputValidationError(
      "INVALID_SOURCE_URL",
      "URL must not contain control characters.",
    );
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > maxUrlLength) {
    throw new SourceDedupInputValidationError(
      "INVALID_SOURCE_URL",
      `URL must be between 1 and ${maxUrlLength} characters.`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SourceDedupInputValidationError("INVALID_SOURCE_URL", `Malformed URL: '${trimmed}'.`);
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "https:" && !(options.allowHttp === true && protocol === "http:")) {
    throw new SourceDedupInputValidationError(
      "INVALID_SOURCE_URL",
      `Unsupported or insecure URL protocol '${protocol}'.`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new SourceDedupInputValidationError(
      "INVALID_SOURCE_URL",
      "URL must not contain embedded credentials.",
    );
  }

  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (isBlockedPrivateOrLoopbackHost(normalizedHost)) {
    throw new SourceDedupInputValidationError(
      "INVALID_SOURCE_URL",
      `URL host '${normalizedHost}' is blocked by SSRF/private-network policy.`,
    );
  }

  const portPart =
    parsed.port &&
    !((protocol === "https:" && parsed.port === "443") || (protocol === "http:" && parsed.port === "80"))
      ? `:${parsed.port}`
      : "";

  const normalizedPath =
    parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;

  const keptParams: Array<[string, string]> = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith("utm_") || TRACKING_QUERY_PARAMS.has(lowerKey)) continue;
    keptParams.push([key, value]);
  }
  keptParams.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  const search =
    keptParams.length > 0
      ? `?${keptParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
      : "";

  return `${protocol}//${normalizedHost}${portPart}${normalizedPath === "/" ? "" : normalizedPath}${search}`;
}

function isDomainVerified(hostname: string, verifiedDomains: readonly string[]): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, "");
  return verifiedDomains.some(
    (domain) => normalized === domain || normalized.endsWith(`.${domain}`),
  );
}

export function createInMemorySourceDedupInputValidationPorts() {
  const admittedByUrl = new Map<string, ValidatedAdmittedSource>();
  const quarantined: QuarantinedInputRecord[] = [];
  const audits: InputValidationAuditRecord[] = [];
  const events: SourceDedupInputValidationOutboxEvent[] = [];

  const store: SourceDedupInputValidationStorePort = {
    async findAdmittedByCanonicalUrl(canonicalUrl) {
      const found = admittedByUrl.get(canonicalUrl);
      return found ? structuredClone(found) : null;
    },
    async saveAdmittedSource(source) {
      admittedByUrl.set(source.canonicalUrl, structuredClone(source));
    },
    async listAdmittedSources() {
      return Array.from(admittedByUrl.values()).map((s) => structuredClone(s));
    },
    async saveQuarantinedRecord(record) {
      quarantined.push(structuredClone(record));
    },
    async listQuarantinedRecords() {
      return quarantined.map((q) => structuredClone(q));
    },
    async saveAuditRecord(record) {
      audits.push(structuredClone(record));
    },
    async listAuditRecords() {
      return audits.map((a) => structuredClone(a));
    },
  };

  const outbox: SourceDedupInputValidationOutboxPort = {
    async append(event) {
      if (events.length >= SOURCE_DEDUP_INPUT_VALIDATION_DEFAULTS.maxOutboxEvents) {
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

export class EvNewsSourceDedupInputValidationGuardService {
  private readonly verifiedDomains: string[];
  private readonly allowHttp: boolean;
  private readonly maxTitleLength: number;
  private readonly maxUrlLength: number;
  private readonly maxCitations: number;

  constructor(
    private readonly store: SourceDedupInputValidationStorePort,
    private readonly outbox: SourceDedupInputValidationOutboxPort,
    private readonly options: {
      verifiedDomains?: string[];
      allowHttp?: boolean;
      maxTitleLength?: number;
      maxUrlLength?: number;
      maxCitations?: number;
      now?: () => Date;
      envSource?: Record<string, string | undefined>;
    } = {},
  ) {
    const cfg = parseSourceDedupInputValidationConfig(
      {
        verifiedDomains: options.verifiedDomains,
        allowHttp: options.allowHttp,
        maxTitleLength: options.maxTitleLength,
        maxUrlLength: options.maxUrlLength,
        maxCitations: options.maxCitations,
      },
      options.envSource,
    );
    this.verifiedDomains = cfg.verifiedDomains;
    this.allowHttp = cfg.allowHttp;
    this.maxTitleLength = cfg.maxTitleLength;
    this.maxUrlLength = cfg.maxUrlLength;
    this.maxCitations = cfg.maxCitations;
  }

  private currentDate(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private async recordQuarantine(params: {
    articleId: string;
    rawSourceUrl: string;
    canonicalUrl: string | null;
    reason: SourceDedupInputValidationErrorCode;
    message: string;
    actorRole: string;
    nowIso: string;
  }): Promise<never> {
    const safeArticleId = params.articleId || "unknown-article";
    await this.store.saveQuarantinedRecord({
      id: crypto.randomUUID(),
      articleId: safeArticleId,
      rawSourceUrl: params.rawSourceUrl,
      canonicalUrl: params.canonicalUrl,
      reason: params.reason,
      actorRole: params.actorRole,
      quarantinedAt: params.nowIso,
    });
    await this.store.saveAuditRecord({
      id: crypto.randomUUID(),
      articleId: safeArticleId,
      canonicalUrl: params.canonicalUrl,
      outcome: "QUARANTINED",
      reason: params.reason,
      actorRole: params.actorRole,
      recordedAt: params.nowIso,
    });
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/dedup-engine/source-dedup-input-validation-guard",
      type: "den.news.source.quarantined.v1",
      subject: safeArticleId,
      time: params.nowIso,
      datacontenttype: "application/json",
      data: {
        articleId: safeArticleId,
        canonicalUrl: params.canonicalUrl,
        reason: params.reason,
        actorRole: params.actorRole,
      },
    });
    throw new SourceDedupInputValidationError(params.reason, params.message, params.articleId || undefined);
  }

  private validatePayloadBoundary(raw: unknown):
    | { ok: true; value: ValidatedSourceSubmission }
    | {
        ok: false;
        articleId: string;
        rawSourceUrl: string;
        canonicalUrl: string | null;
        actorRole: string;
        code: SourceDedupInputValidationErrorCode;
        message: string;
      } {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return {
        ok: false,
        articleId: "unknown-article",
        rawSourceUrl: "",
        canonicalUrl: null,
        actorRole: "unknown-actor",
        code: "MALFORMED_PAYLOAD",
        message: "Submission payload must be a plain JSON object.",
      };
    }

    const record = raw as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (FORBIDDEN_OWN_KEYS.has(key)) {
        return {
          ok: false,
          articleId: "unknown-article",
          rawSourceUrl: "",
          canonicalUrl: null,
          actorRole: "unknown-actor",
          code: "MALFORMED_PAYLOAD",
          message: `Payload contains forbidden key '${key}'.`,
        };
      }
    }

    const actorRole =
      typeof record.actorRole === "string" && record.actorRole.trim()
        ? record.actorRole.trim()
        : "ingestion-worker";
    const rawArticleId = typeof record.articleId === "string" ? record.articleId.trim() : "";
    const rawSourceUrl = typeof record.sourceUrl === "string" ? record.sourceUrl : "";

    if (!rawArticleId || CONTROL_CHAR_REGEX.test(rawArticleId) || !SAFE_ARTICLE_ID_REGEX.test(rawArticleId)) {
      return {
        ok: false,
        articleId: rawArticleId || "unknown-article",
        rawSourceUrl,
        canonicalUrl: null,
        actorRole,
        code: "INVALID_ARTICLE_ID",
        message: "articleId must be a safe non-empty identifier (alphanumeric, '.', '_', ':', '-').",
      };
    }

    const rawTitle = typeof record.title === "string" ? record.title : "";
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
        rawSourceUrl,
        canonicalUrl: null,
        actorRole,
        code: "INVALID_TITLE",
        message: `title must be plain text between 1 and ${this.maxTitleLength} chars with no control chars or executable markup.`,
      };
    }

    let canonicalUrl: string;
    try {
      canonicalUrl = canonicalizeValidatedSourceUrl(rawSourceUrl, {
        allowHttp: this.allowHttp,
        maxUrlLength: this.maxUrlLength,
      });
    } catch (err) {
      return {
        ok: false,
        articleId: rawArticleId,
        rawSourceUrl,
        canonicalUrl: null,
        actorRole,
        code: "INVALID_SOURCE_URL",
        message: err instanceof Error ? err.message : "Invalid source URL.",
      };
    }

    const sourceHost = new URL(canonicalUrl).hostname;
    if (!isDomainVerified(sourceHost, this.verifiedDomains)) {
      return {
        ok: false,
        articleId: rawArticleId,
        rawSourceUrl,
        canonicalUrl,
        actorRole,
        code: "UNVERIFIED_SOURCE_DOMAIN",
        message: `Source domain '${sourceHost}' is not in verified allowlist.`,
      };
    }

    if (
      !Array.isArray(record.citations) ||
      record.citations.length === 0 ||
      record.citations.length > this.maxCitations
    ) {
      return {
        ok: false,
        articleId: rawArticleId,
        rawSourceUrl,
        canonicalUrl,
        actorRole,
        code: "INVALID_CITATIONS",
        message: `citations must be an array of 1 to ${this.maxCitations} verified URLs.`,
      };
    }

    const citationSet = new Set<string>();
    const canonicalCitations: string[] = [];
    for (const rawCitation of record.citations) {
      if (typeof rawCitation !== "string") {
        return {
          ok: false,
          articleId: rawArticleId,
          rawSourceUrl,
          canonicalUrl,
          actorRole,
          code: "INVALID_CITATIONS",
          message: "Every citation entry must be a string URL.",
        };
      }
      let canonicalCitation: string;
      try {
        canonicalCitation = canonicalizeValidatedSourceUrl(rawCitation, {
          allowHttp: this.allowHttp,
          maxUrlLength: this.maxUrlLength,
        });
      } catch {
        return {
          ok: false,
          articleId: rawArticleId,
          rawSourceUrl,
          canonicalUrl,
          actorRole,
          code: "UNVERIFIED_CITATION_DOMAIN",
          message: `Citation URL '${rawCitation}' is malformed or disallowed.`,
        };
      }
      const citationHost = new URL(canonicalCitation).hostname;
      if (!isDomainVerified(citationHost, this.verifiedDomains)) {
        return {
          ok: false,
          articleId: rawArticleId,
          rawSourceUrl,
          canonicalUrl,
          actorRole,
          code: "UNVERIFIED_CITATION_DOMAIN",
          message: `Citation domain '${citationHost}' is not in verified allowlist.`,
        };
      }
      if (!citationSet.has(canonicalCitation)) {
        citationSet.add(canonicalCitation);
        canonicalCitations.push(canonicalCitation);
      }
    }

    const canonicalFingerprint = crypto
      .createHash("sha256")
      .update(JSON.stringify({ canonicalUrl, canonicalCitations }))
      .digest("hex");

    return {
      ok: true,
      value: {
        articleId: rawArticleId,
        title: trimmedTitle,
        canonicalUrl,
        canonicalCitations,
        actorRole,
        canonicalFingerprint,
      },
    };
  }

  async validateAndAdmitSubmission(rawPayload: unknown): Promise<ValidatedSourceSubmissionResult> {
    const nowIso = this.currentDate().toISOString();
    const boundary = this.validatePayloadBoundary(rawPayload);
    if (!boundary.ok) {
      return this.recordQuarantine({
        articleId: boundary.articleId,
        rawSourceUrl: boundary.rawSourceUrl,
        canonicalUrl: boundary.canonicalUrl,
        reason: boundary.code,
        message: boundary.message,
        actorRole: boundary.actorRole,
        nowIso,
      });
    }

    const validated = boundary.value;
    const existing = await this.store.findAdmittedByCanonicalUrl(validated.canonicalUrl);
    if (existing) {
      return this.recordQuarantine({
        articleId: validated.articleId,
        rawSourceUrl: validated.canonicalUrl,
        canonicalUrl: validated.canonicalUrl,
        reason: "DUPLICATE_SOURCE_URL",
        message: `Canonical URL '${validated.canonicalUrl}' duplicates admitted article '${existing.articleId}'.`,
        actorRole: validated.actorRole,
        nowIso,
      });
    }

    await this.store.saveAdmittedSource({
      articleId: validated.articleId,
      title: validated.title,
      canonicalUrl: validated.canonicalUrl,
      canonicalCitations: validated.canonicalCitations,
      canonicalFingerprint: validated.canonicalFingerprint,
      actorRole: validated.actorRole,
      admittedAt: nowIso,
    });
    await this.store.saveAuditRecord({
      id: crypto.randomUUID(),
      articleId: validated.articleId,
      canonicalUrl: validated.canonicalUrl,
      outcome: "ACCEPTED",
      actorRole: validated.actorRole,
      recordedAt: nowIso,
    });
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/dedup-engine/source-dedup-input-validation-guard",
      type: "den.news.source.input_validated.v1",
      subject: validated.articleId,
      time: nowIso,
      datacontenttype: "application/json",
      data: {
        articleId: validated.articleId,
        canonicalUrl: validated.canonicalUrl,
        verifiedCitationCount: validated.canonicalCitations.length,
        canonicalFingerprint: validated.canonicalFingerprint,
        actorRole: validated.actorRole,
      },
    });

    return {
      articleId: validated.articleId,
      title: validated.title,
      canonicalUrl: validated.canonicalUrl,
      canonicalCitations: validated.canonicalCitations,
      verifiedCitationCount: validated.canonicalCitations.length,
      canonicalFingerprint: validated.canonicalFingerprint,
      admittedAt: nowIso,
    };
  }

  async validateBatchFailClosed(rawPayloads: unknown[]): Promise<ValidatedSourceSubmissionResult[]> {
    const nowIso = this.currentDate().toISOString();
    if (!Array.isArray(rawPayloads) || rawPayloads.length === 0) {
      throw new SourceDedupInputValidationError(
        "MALFORMED_PAYLOAD",
        "Batch submission must be a non-empty array.",
      );
    }

    // Phase 1: Validate every item & detect store/intra-batch duplicates before any admission
    const validatedItems: ValidatedSourceSubmission[] = [];
    const seenUrls = new Set<string>();
    for (const rawItem of rawPayloads) {
      const boundary = this.validatePayloadBoundary(rawItem);
      if (!boundary.ok) {
        return this.recordQuarantine({
          articleId: boundary.articleId,
          rawSourceUrl: boundary.rawSourceUrl,
          canonicalUrl: boundary.canonicalUrl,
          reason: boundary.code,
          message: boundary.message,
          actorRole: boundary.actorRole,
          nowIso,
        });
      }
      const item = boundary.value;
      if (seenUrls.has(item.canonicalUrl) || (await this.store.findAdmittedByCanonicalUrl(item.canonicalUrl))) {
        return this.recordQuarantine({
          articleId: item.articleId,
          rawSourceUrl: item.canonicalUrl,
          canonicalUrl: item.canonicalUrl,
          reason: "DUPLICATE_SOURCE_URL",
          message: `Duplicate canonical URL '${item.canonicalUrl}' detected in batch.`,
          actorRole: item.actorRole,
          nowIso,
        });
      }
      seenUrls.add(item.canonicalUrl);
      validatedItems.push(item);
    }

    // Phase 2: Atomic admission once all items pass boundary and dedup checks
    const results: ValidatedSourceSubmissionResult[] = [];
    for (const item of validatedItems) {
      await this.store.saveAdmittedSource({
        articleId: item.articleId,
        title: item.title,
        canonicalUrl: item.canonicalUrl,
        canonicalCitations: item.canonicalCitations,
        canonicalFingerprint: item.canonicalFingerprint,
        actorRole: item.actorRole,
        admittedAt: nowIso,
      });
      await this.store.saveAuditRecord({
        id: crypto.randomUUID(),
        articleId: item.articleId,
        canonicalUrl: item.canonicalUrl,
        outcome: "ACCEPTED",
        actorRole: item.actorRole,
        recordedAt: nowIso,
      });
      await this.outbox.append({
        specversion: "1.0",
        id: crypto.randomUUID(),
        source: "/den/services/dedup-engine/source-dedup-input-validation-guard",
        type: "den.news.source.input_validated.v1",
        subject: item.articleId,
        time: nowIso,
        datacontenttype: "application/json",
        data: {
          articleId: item.articleId,
          canonicalUrl: item.canonicalUrl,
          verifiedCitationCount: item.canonicalCitations.length,
          canonicalFingerprint: item.canonicalFingerprint,
          actorRole: item.actorRole,
        },
      });
      results.push({
        articleId: item.articleId,
        title: item.title,
        canonicalUrl: item.canonicalUrl,
        canonicalCitations: item.canonicalCitations,
        verifiedCitationCount: item.canonicalCitations.length,
        canonicalFingerprint: item.canonicalFingerprint,
        admittedAt: nowIso,
      });
    }
    return results;
  }
}
