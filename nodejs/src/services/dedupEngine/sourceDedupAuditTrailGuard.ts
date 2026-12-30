import crypto from "node:crypto";

export const SOURCE_DEDUP_AUDIT_DEFAULTS = {
  verifiedDomains: [
    "electrek.co",
    "insideevs.com",
    "cleantechnica.com",
    "chargedevs.com",
    "greencarreports.com",
  ],
  allowHttp: false,
  maxChainEntries: 2048,
  maxOutboxEvents: 512,
} as const;

const TRACKING_QUERY_PARAMS = new Set([
  "fbclid",
  "gclid",
  "ref",
  "mc_cid",
  "mc_eid",
]);

const GENESIS_HASH = "0".repeat(64);

export type SourceDedupLifecycleState =
  | "INGESTED"
  | "VERIFIED"
  | "QUARANTINED"
  | "PUBLISHED";

export type SourceDedupAuditErrorCode =
  | "INVALID_ACTOR"
  | "MISSING_ARTICLE_ID"
  | "INVALID_SOURCE_URL"
  | "UNVERIFIED_SOURCE_DOMAIN"
  | "DUPLICATE_SOURCE_URL"
  | "MISSING_CITATIONS"
  | "UNVERIFIED_CITATION_DOMAIN"
  | "ARTICLE_NOT_FOUND"
  | "INVALID_STATE_TRANSITION"
  | "AUDIT_CHAIN_TAMPERED";

export class SourceDedupAuditError extends Error {
  constructor(
    public readonly code: SourceDedupAuditErrorCode,
    message: string,
    public readonly articleId?: string,
  ) {
    super(message);
    this.name = "SourceDedupAuditError";
  }
}

export type AuditedSourceSubmissionRequest = {
  articleId: string;
  title: string;
  sourceUrl: string;
  citations: string[];
  actorRole: string;
  correlationId?: string;
};

export type AuditedSourceSubmissionResult = {
  articleId: string;
  canonicalUrl: string;
  canonicalCitations: string[];
  verifiedCitationCount: number;
  state: SourceDedupLifecycleState;
  auditEntryHash: string;
  sequence: number;
  evaluatedAt: string;
};

export type AdmittedAuditedArticle = {
  articleId: string;
  title: string;
  canonicalUrl: string;
  canonicalCitations: string[];
  state: SourceDedupLifecycleState;
  admittedAt: string;
  updatedAt: string;
};

export type QuarantinedSourceRecord = {
  id: string;
  articleId: string;
  rawSourceUrl: string;
  canonicalUrl: string | null;
  reason: SourceDedupAuditErrorCode;
  actorRole: string;
  correlationId: string;
  quarantinedAt: string;
};

export type SourceDedupAuditEntry = {
  id: string;
  sequence: number;
  prevHash: string;
  entryHash: string;
  articleId: string;
  canonicalUrl: string | null;
  fromState: SourceDedupLifecycleState;
  toState: SourceDedupLifecycleState;
  decision: "VERIFIED" | "QUARANTINED" | "TRANSITIONED";
  actorRole: string;
  reason: string;
  correlationId: string;
  recordedAt: string;
};

export type SourceStateTransitionRequest = {
  articleId: string;
  targetState: SourceDedupLifecycleState;
  actorRole: string;
  correlationId?: string;
  justification?: string;
};

export type AuditChainVerificationResult = {
  valid: boolean;
  checkedCount: number;
  brokenAtSequence?: number;
  reason?: string;
};

export type SourceDedupAuditOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/dedup-engine/source-dedup-audit-trail-guard";
  type:
    | "den.news.source.audit_verified.v1"
    | "den.news.source.quarantined.v1"
    | "den.news.source.state_transitioned.v1";
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};

export interface SourceDedupAuditStorePort {
  findAdmittedByCanonicalUrl(canonicalUrl: string): Promise<AdmittedAuditedArticle | null>;
  findAdmittedByArticleId(articleId: string): Promise<AdmittedAuditedArticle | null>;
  findQuarantinedByArticleId(articleId: string): Promise<QuarantinedSourceRecord | null>;
  saveAdmittedArticle(article: AdmittedAuditedArticle): Promise<void>;
  saveQuarantinedRecord(record: QuarantinedSourceRecord): Promise<void>;
  listAdmittedArticles(): Promise<AdmittedAuditedArticle[]>;
  listQuarantinedRecords(): Promise<QuarantinedSourceRecord[]>;
  appendAuditEntry(entry: SourceDedupAuditEntry): Promise<void>;
  listAuditEntries(): Promise<SourceDedupAuditEntry[]>;
  getLastAuditEntry(): Promise<SourceDedupAuditEntry | null>;
}

export interface SourceDedupAuditOutboxPort {
  append(event: SourceDedupAuditOutboxEvent): Promise<void>;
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

export function parseSourceDedupAuditConfig(
  overrides: {
    verifiedDomains?: string[];
    allowHttp?: boolean;
    maxChainEntries?: number;
  } = {},
  envSource: Record<string, string | undefined> = process.env,
): {
  verifiedDomains: string[];
  allowHttp: boolean;
  maxChainEntries: number;
} {
  let verifiedDomains: string[];
  if (Array.isArray(overrides.verifiedDomains) && overrides.verifiedDomains.length > 0) {
    verifiedDomains = normalizeDomainList(overrides.verifiedDomains);
  } else {
    const rawCsv = String(envSource.DEN_DEDUP_AUDIT_VERIFIED_DOMAINS_CSV || "").trim();
    const parsedCsv = rawCsv ? normalizeDomainList(rawCsv.split(",")) : [];
    verifiedDomains =
      parsedCsv.length > 0 ? parsedCsv : [...SOURCE_DEDUP_AUDIT_DEFAULTS.verifiedDomains];
  }

  const envAllowHttp = parseEnvBool(envSource.DEN_DEDUP_AUDIT_ALLOW_HTTP);
  const allowHttp =
    typeof overrides.allowHttp === "boolean"
      ? overrides.allowHttp
      : envAllowHttp !== undefined
        ? envAllowHttp
        : SOURCE_DEDUP_AUDIT_DEFAULTS.allowHttp;

  const envMaxChain = parseEnvPositiveInt(envSource.DEN_DEDUP_AUDIT_MAX_CHAIN_ENTRIES);
  const maxChainEntries =
    typeof overrides.maxChainEntries === "number" &&
    Number.isFinite(overrides.maxChainEntries) &&
    overrides.maxChainEntries >= 1
      ? Math.floor(overrides.maxChainEntries)
      : Number.isFinite(envMaxChain)
        ? envMaxChain
        : SOURCE_DEDUP_AUDIT_DEFAULTS.maxChainEntries;

  return { verifiedDomains, allowHttp, maxChainEntries };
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

  // IPv4 dotted-quad check (loopback, RFC1918, link-local/metadata, CGNAT, unspecified)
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

  // IPv6 loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10)
  if (hostname.includes(":")) {
    const normalizedV6 = hostname.split("%")[0];
    if (normalizedV6 === "::1" || normalizedV6 === "::") return true;
    const firstHextet = normalizedV6.split(":")[0] || "";
    if (/^f[cd]/i.test(firstHextet) || /^fe[89ab]/i.test(firstHextet)) return true;
  }

  return false;
}

export function canonicalizeAuditedSourceUrl(
  rawUrl: string,
  options: { allowHttp?: boolean } = {},
): string {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    throw new SourceDedupAuditError("INVALID_SOURCE_URL", "Source URL must be non-empty.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SourceDedupAuditError("INVALID_SOURCE_URL", `Malformed URL: '${trimmed}'.`);
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "https:" && !(options.allowHttp === true && protocol === "http:")) {
    throw new SourceDedupAuditError(
      "INVALID_SOURCE_URL",
      `Unsupported or insecure URL protocol '${protocol}'.`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new SourceDedupAuditError(
      "INVALID_SOURCE_URL",
      "URL must not contain embedded credentials.",
    );
  }

  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (isBlockedPrivateOrLoopbackHost(normalizedHost)) {
    throw new SourceDedupAuditError(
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

export function computeAuditEntryHash(entry: Omit<SourceDedupAuditEntry, "entryHash">): string {
  const payload = JSON.stringify({
    id: entry.id,
    sequence: entry.sequence,
    prevHash: entry.prevHash,
    articleId: entry.articleId,
    canonicalUrl: entry.canonicalUrl,
    fromState: entry.fromState,
    toState: entry.toState,
    decision: entry.decision,
    actorRole: entry.actorRole,
    reason: entry.reason,
    correlationId: entry.correlationId,
    recordedAt: entry.recordedAt,
  });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

export function createInMemorySourceDedupAuditPorts() {
  const admittedById = new Map<string, AdmittedAuditedArticle>();
  const admittedByUrl = new Map<string, string>();
  const quarantinedById = new Map<string, QuarantinedSourceRecord>();
  const quarantinedList: QuarantinedSourceRecord[] = [];
  const auditEntries: SourceDedupAuditEntry[] = [];
  const events: SourceDedupAuditOutboxEvent[] = [];

  const store: SourceDedupAuditStorePort = {
    async findAdmittedByCanonicalUrl(canonicalUrl) {
      const id = admittedByUrl.get(canonicalUrl);
      if (!id) return null;
      const found = admittedById.get(id);
      return found ? structuredClone(found) : null;
    },
    async findAdmittedByArticleId(articleId) {
      const found = admittedById.get(articleId);
      return found ? structuredClone(found) : null;
    },
    async findQuarantinedByArticleId(articleId) {
      const found = quarantinedById.get(articleId);
      return found ? structuredClone(found) : null;
    },
    async saveAdmittedArticle(article) {
      const cloned = structuredClone(article);
      admittedById.set(cloned.articleId, cloned);
      admittedByUrl.set(cloned.canonicalUrl, cloned.articleId);
    },
    async saveQuarantinedRecord(record) {
      const cloned = structuredClone(record);
      quarantinedById.set(cloned.articleId, cloned);
      quarantinedList.push(cloned);
    },
    async listAdmittedArticles() {
      return Array.from(admittedById.values()).map((a) => structuredClone(a));
    },
    async listQuarantinedRecords() {
      return quarantinedList.map((q) => structuredClone(q));
    },
    async appendAuditEntry(entry) {
      auditEntries.push(structuredClone(entry));
    },
    async listAuditEntries() {
      return auditEntries.map((e) => structuredClone(e));
    },
    async getLastAuditEntry() {
      const last = auditEntries[auditEntries.length - 1];
      return last ? structuredClone(last) : null;
    },
  };

  const outbox: SourceDedupAuditOutboxPort = {
    async append(event) {
      if (events.length >= SOURCE_DEDUP_AUDIT_DEFAULTS.maxOutboxEvents) {
        events.shift();
      }
      events.push(structuredClone(event));
    },
  };

  return {
    store,
    outbox,
    outboxEvents: () => events.map((e) => structuredClone(e)),
    tamperAuditEntryForTest: (index: number, patch: Partial<SourceDedupAuditEntry>) => {
      if (index >= 0 && index < auditEntries.length) {
        auditEntries[index] = { ...auditEntries[index], ...patch };
      }
    },
  };
}

export class EvNewsSourceDedupAuditTrailGuardService {
  private readonly verifiedDomains: string[];
  private readonly allowHttp: boolean;
  private readonly maxChainEntries: number;

  constructor(
    private readonly store: SourceDedupAuditStorePort,
    private readonly outbox: SourceDedupAuditOutboxPort,
    private readonly options: {
      verifiedDomains?: string[];
      allowHttp?: boolean;
      maxChainEntries?: number;
      now?: () => Date;
      envSource?: Record<string, string | undefined>;
    } = {},
  ) {
    const cfg = parseSourceDedupAuditConfig(
      {
        verifiedDomains: options.verifiedDomains,
        allowHttp: options.allowHttp,
        maxChainEntries: options.maxChainEntries,
      },
      options.envSource,
    );
    this.verifiedDomains = cfg.verifiedDomains;
    this.allowHttp = cfg.allowHttp;
    this.maxChainEntries = cfg.maxChainEntries;
  }

  private currentDate(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private async appendChainedAuditEntry(params: {
    articleId: string;
    canonicalUrl: string | null;
    fromState: SourceDedupLifecycleState;
    toState: SourceDedupLifecycleState;
    decision: SourceDedupAuditEntry["decision"];
    actorRole: string;
    reason: string;
    correlationId: string;
    recordedAt: string;
  }): Promise<SourceDedupAuditEntry> {
    const last = await this.store.getLastAuditEntry();
    const sequence = last ? last.sequence + 1 : 1;
    if (sequence > this.maxChainEntries) {
      throw new SourceDedupAuditError(
        "AUDIT_CHAIN_TAMPERED",
        `Audit chain exceeded configured capacity (${this.maxChainEntries}).`,
        params.articleId,
      );
    }
    const prevHash = last ? last.entryHash : GENESIS_HASH;
    const baseEntry: Omit<SourceDedupAuditEntry, "entryHash"> = {
      id: crypto.randomUUID(),
      sequence,
      prevHash,
      articleId: params.articleId,
      canonicalUrl: params.canonicalUrl,
      fromState: params.fromState,
      toState: params.toState,
      decision: params.decision,
      actorRole: params.actorRole,
      reason: params.reason,
      correlationId: params.correlationId,
      recordedAt: params.recordedAt,
    };
    const entry: SourceDedupAuditEntry = {
      ...baseEntry,
      entryHash: computeAuditEntryHash(baseEntry),
    };
    await this.store.appendAuditEntry(entry);
    return entry;
  }

  private async recordQuarantine(params: {
    articleId: string;
    rawSourceUrl: string;
    canonicalUrl: string | null;
    reason: SourceDedupAuditErrorCode;
    message: string;
    actorRole: string;
    correlationId: string;
    now: Date;
  }): Promise<never> {
    const nowIso = params.now.toISOString();
    await this.store.saveQuarantinedRecord({
      id: crypto.randomUUID(),
      articleId: params.articleId,
      rawSourceUrl: params.rawSourceUrl,
      canonicalUrl: params.canonicalUrl,
      reason: params.reason,
      actorRole: params.actorRole,
      correlationId: params.correlationId,
      quarantinedAt: nowIso,
    });
    const auditEntry = await this.appendChainedAuditEntry({
      articleId: params.articleId,
      canonicalUrl: params.canonicalUrl,
      fromState: "INGESTED",
      toState: "QUARANTINED",
      decision: "QUARANTINED",
      actorRole: params.actorRole,
      reason: params.reason,
      correlationId: params.correlationId,
      recordedAt: nowIso,
    });
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/dedup-engine/source-dedup-audit-trail-guard",
      type: "den.news.source.quarantined.v1",
      subject: params.articleId,
      time: nowIso,
      datacontenttype: "application/json",
      data: {
        articleId: params.articleId,
        canonicalUrl: params.canonicalUrl,
        reason: params.reason,
        actorRole: params.actorRole,
        correlationId: params.correlationId,
        auditEntryHash: auditEntry.entryHash,
        sequence: auditEntry.sequence,
      },
    });
    throw new SourceDedupAuditError(params.reason, params.message, params.articleId);
  }

  async evaluateAndAuditSubmission(
    request: AuditedSourceSubmissionRequest,
  ): Promise<AuditedSourceSubmissionResult> {
    const actorRole = String(request.actorRole || "").trim();
    if (!actorRole) {
      throw new SourceDedupAuditError("INVALID_ACTOR", "Request must specify a non-empty actorRole.");
    }
    const articleId = String(request.articleId || "").trim();
    if (!articleId) {
      throw new SourceDedupAuditError("MISSING_ARTICLE_ID", "Submission must include a non-empty articleId.");
    }
    const correlationId = String(request.correlationId || "").trim() || crypto.randomUUID();
    const now = this.currentDate();
    const nowIso = now.toISOString();

    let canonicalUrl: string;
    try {
      canonicalUrl = canonicalizeAuditedSourceUrl(request.sourceUrl, { allowHttp: this.allowHttp });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid source URL.";
      return this.recordQuarantine({
        articleId,
        rawSourceUrl: String(request.sourceUrl || ""),
        canonicalUrl: null,
        reason: "INVALID_SOURCE_URL",
        message: msg,
        actorRole,
        correlationId,
        now,
      });
    }

    const sourceHost = new URL(canonicalUrl).hostname;
    if (!isDomainVerified(sourceHost, this.verifiedDomains)) {
      return this.recordQuarantine({
        articleId,
        rawSourceUrl: request.sourceUrl,
        canonicalUrl,
        reason: "UNVERIFIED_SOURCE_DOMAIN",
        message: `Source domain '${sourceHost}' is not in verified allowlist.`,
        actorRole,
        correlationId,
        now,
      });
    }

    const existing = await this.store.findAdmittedByCanonicalUrl(canonicalUrl);
    if (existing) {
      return this.recordQuarantine({
        articleId,
        rawSourceUrl: request.sourceUrl,
        canonicalUrl,
        reason: "DUPLICATE_SOURCE_URL",
        message: `Canonical URL '${canonicalUrl}' duplicates already admitted article '${existing.articleId}'.`,
        actorRole,
        correlationId,
        now,
      });
    }

    if (!Array.isArray(request.citations) || request.citations.length === 0) {
      return this.recordQuarantine({
        articleId,
        rawSourceUrl: request.sourceUrl,
        canonicalUrl,
        reason: "MISSING_CITATIONS",
        message: "Submission must include at least one verifiable citation URL.",
        actorRole,
        correlationId,
        now,
      });
    }

    const citationSet = new Set<string>();
    const canonicalCitations: string[] = [];
    for (const rawCitation of request.citations) {
      let canonicalCitation: string;
      try {
        canonicalCitation = canonicalizeAuditedSourceUrl(rawCitation, { allowHttp: this.allowHttp });
      } catch {
        return this.recordQuarantine({
          articleId,
          rawSourceUrl: request.sourceUrl,
          canonicalUrl,
          reason: "UNVERIFIED_CITATION_DOMAIN",
          message: `Citation URL '${String(rawCitation)}' is malformed or disallowed.`,
          actorRole,
          correlationId,
          now,
        });
      }
      const citationHost = new URL(canonicalCitation).hostname;
      if (!isDomainVerified(citationHost, this.verifiedDomains)) {
        return this.recordQuarantine({
          articleId,
          rawSourceUrl: request.sourceUrl,
          canonicalUrl,
          reason: "UNVERIFIED_CITATION_DOMAIN",
          message: `Citation domain '${citationHost}' is not in verified allowlist.`,
          actorRole,
          correlationId,
          now,
        });
      }
      if (!citationSet.has(canonicalCitation)) {
        citationSet.add(canonicalCitation);
        canonicalCitations.push(canonicalCitation);
      }
    }

    await this.store.saveAdmittedArticle({
      articleId,
      title: String(request.title || "").trim(),
      canonicalUrl,
      canonicalCitations,
      state: "VERIFIED",
      admittedAt: nowIso,
      updatedAt: nowIso,
    });

    const auditEntry = await this.appendChainedAuditEntry({
      articleId,
      canonicalUrl,
      fromState: "INGESTED",
      toState: "VERIFIED",
      decision: "VERIFIED",
      actorRole,
      reason: "SOURCE_AND_CITATIONS_VERIFIED",
      correlationId,
      recordedAt: nowIso,
    });

    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/dedup-engine/source-dedup-audit-trail-guard",
      type: "den.news.source.audit_verified.v1",
      subject: articleId,
      time: nowIso,
      datacontenttype: "application/json",
      data: {
        articleId,
        canonicalUrl,
        verifiedCitationCount: canonicalCitations.length,
        actorRole,
        correlationId,
        auditEntryHash: auditEntry.entryHash,
        sequence: auditEntry.sequence,
      },
    });

    return {
      articleId,
      canonicalUrl,
      canonicalCitations,
      verifiedCitationCount: canonicalCitations.length,
      state: "VERIFIED",
      auditEntryHash: auditEntry.entryHash,
      sequence: auditEntry.sequence,
      evaluatedAt: nowIso,
    };
  }

  async transitionArticleState(
    request: SourceStateTransitionRequest,
  ): Promise<SourceDedupAuditEntry> {
    const actorRole = String(request.actorRole || "").trim();
    if (!actorRole) {
      throw new SourceDedupAuditError("INVALID_ACTOR", "Transition must specify a non-empty actorRole.");
    }
    const articleId = String(request.articleId || "").trim();
    if (!articleId) {
      throw new SourceDedupAuditError("MISSING_ARTICLE_ID", "Transition must specify a non-empty articleId.");
    }
    const correlationId = String(request.correlationId || "").trim() || crypto.randomUUID();
    const justification = String(request.justification || "").trim();
    const nowIso = this.currentDate().toISOString();

    const admitted = await this.store.findAdmittedByArticleId(articleId);
    if (admitted) {
      const fromState = admitted.state;
      const isValid =
        (fromState === "VERIFIED" && request.targetState === "PUBLISHED") ||
        (fromState === "VERIFIED" && request.targetState === "QUARANTINED");
      if (!isValid) {
        throw new SourceDedupAuditError(
          "INVALID_STATE_TRANSITION",
          `Transition '${fromState} -> ${request.targetState}' is not permitted for article '${articleId}'.`,
          articleId,
        );
      }

      await this.store.saveAdmittedArticle({
        ...admitted,
        state: request.targetState,
        updatedAt: nowIso,
      });

      const entry = await this.appendChainedAuditEntry({
        articleId,
        canonicalUrl: admitted.canonicalUrl,
        fromState,
        toState: request.targetState,
        decision: "TRANSITIONED",
        actorRole,
        reason: justification || `${fromState}_TO_${request.targetState}`,
        correlationId,
        recordedAt: nowIso,
      });

      await this.outbox.append({
        specversion: "1.0",
        id: crypto.randomUUID(),
        source: "/den/services/dedup-engine/source-dedup-audit-trail-guard",
        type: "den.news.source.state_transitioned.v1",
        subject: articleId,
        time: nowIso,
        datacontenttype: "application/json",
        data: {
          articleId,
          fromState,
          toState: request.targetState,
          actorRole,
          correlationId,
          auditEntryHash: entry.entryHash,
          sequence: entry.sequence,
        },
      });
      return entry;
    }

    const quarantined = await this.store.findQuarantinedByArticleId(articleId);
    if (quarantined) {
      if (
        request.targetState !== "VERIFIED" ||
        actorRole !== "owner" ||
        !justification ||
        !quarantined.canonicalUrl
      ) {
        throw new SourceDedupAuditError(
          "INVALID_STATE_TRANSITION",
          `Quarantined article '${articleId}' may only transition to VERIFIED by owner with explicit justification and a canonical URL.`,
          articleId,
        );
      }

      await this.store.saveAdmittedArticle({
        articleId,
        title: "",
        canonicalUrl: quarantined.canonicalUrl,
        canonicalCitations: [],
        state: "VERIFIED",
        admittedAt: nowIso,
        updatedAt: nowIso,
      });

      const entry = await this.appendChainedAuditEntry({
        articleId,
        canonicalUrl: quarantined.canonicalUrl,
        fromState: "QUARANTINED",
        toState: "VERIFIED",
        decision: "TRANSITIONED",
        actorRole,
        reason: justification,
        correlationId,
        recordedAt: nowIso,
      });

      await this.outbox.append({
        specversion: "1.0",
        id: crypto.randomUUID(),
        source: "/den/services/dedup-engine/source-dedup-audit-trail-guard",
        type: "den.news.source.state_transitioned.v1",
        subject: articleId,
        time: nowIso,
        datacontenttype: "application/json",
        data: {
          articleId,
          fromState: "QUARANTINED",
          toState: "VERIFIED",
          actorRole,
          correlationId,
          auditEntryHash: entry.entryHash,
          sequence: entry.sequence,
        },
      });
      return entry;
    }

    throw new SourceDedupAuditError(
      "ARTICLE_NOT_FOUND",
      `No audited or quarantined record found for article '${articleId}'.`,
      articleId,
    );
  }

  async getAuditTrailForArticle(articleId: string): Promise<SourceDedupAuditEntry[]> {
    const trimmed = String(articleId || "").trim();
    const all = await this.store.listAuditEntries();
    return all.filter((entry) => entry.articleId === trimmed);
  }

  async verifyAuditChain(): Promise<AuditChainVerificationResult> {
    const entries = await this.store.listAuditEntries();
    let expectedPrevHash = GENESIS_HASH;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const expectedSeq = i + 1;
      if (entry.sequence !== expectedSeq) {
        return {
          valid: false,
          checkedCount: i + 1,
          brokenAtSequence: entry.sequence,
          reason: `Expected sequence ${expectedSeq}, found ${entry.sequence}.`,
        };
      }
      if (entry.prevHash !== expectedPrevHash) {
        return {
          valid: false,
          checkedCount: i + 1,
          brokenAtSequence: entry.sequence,
          reason: `prevHash mismatch at sequence ${entry.sequence}.`,
        };
      }
      const { entryHash, ...rest } = entry;
      const recomputed = computeAuditEntryHash(rest);
      if (recomputed !== entryHash) {
        return {
          valid: false,
          checkedCount: i + 1,
          brokenAtSequence: entry.sequence,
          reason: `entryHash mismatch at sequence ${entry.sequence}.`,
        };
      }
      expectedPrevHash = entry.entryHash;
    }
    return { valid: true, checkedCount: entries.length };
  }

  async assertAuditChainIntegrity(): Promise<AuditChainVerificationResult> {
    const result = await this.verifyAuditChain();
    if (!result.valid) {
      throw new SourceDedupAuditError(
        "AUDIT_CHAIN_TAMPERED",
        result.reason || "Audit chain integrity check failed.",
      );
    }
    return result;
  }
}
