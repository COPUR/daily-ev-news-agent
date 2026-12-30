import crypto from "node:crypto";

export const SOURCE_DEDUP_CONCURRENCY_DEFAULTS = {
  verifiedDomains: [
    "electrek.co",
    "insideevs.com",
    "cleantechnica.com",
    "chargedevs.com",
    "greencarreports.com",
  ],
  allowHttp: false,
  maxInFlight: 8,
  lockTimeoutMs: 250,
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

export type SourceDedupConcurrencyErrorCode =
  | "MALFORMED_PAYLOAD"
  | "INVALID_ARTICLE_ID"
  | "INVALID_TITLE"
  | "INVALID_SOURCE_URL"
  | "UNVERIFIED_SOURCE_DOMAIN"
  | "INVALID_CITATIONS"
  | "UNVERIFIED_CITATION_DOMAIN"
  | "DUPLICATE_SOURCE_URL"
  | "CONCURRENT_DUPLICATE_SOURCE_URL"
  | "IDEMPOTENCY_KEY_CONFLICT"
  | "CONCURRENCY_LIMIT_EXCEEDED"
  | "LOCK_ACQUISITION_TIMEOUT"
  | "CONCURRENT_WRITE_CONFLICT";

export class SourceDedupConcurrencyError extends Error {
  constructor(
    public readonly code: SourceDedupConcurrencyErrorCode,
    message: string,
    public readonly articleId?: string,
  ) {
    super(message);
    this.name = "SourceDedupConcurrencyError";
  }
}

export type SourceDedupConcurrencyConfig = {
  verifiedDomains: string[];
  allowHttp: boolean;
  maxInFlight: number;
  lockTimeoutMs: number;
  maxTitleLength: number;
  maxUrlLength: number;
  maxCitations: number;
  now?: () => Date;
};

export type ValidatedConcurrentSubmission = {
  articleId: string;
  idempotencyKey: string | null;
  title: string;
  canonicalUrl: string;
  canonicalCitations: string[];
  actorRole: string;
  canonicalFingerprint: string;
};

export type AdmittedConcurrentSource = {
  articleId: string;
  idempotencyKey: string | null;
  title: string;
  canonicalUrl: string;
  canonicalCitations: string[];
  canonicalFingerprint: string;
  actorRole: string;
  admittedAt: string;
  concurrencyVersion: number;
};

export type ConcurrentSourceSubmissionResult = {
  articleId: string;
  idempotencyKey: string | null;
  title: string;
  canonicalUrl: string;
  canonicalCitations: string[];
  verifiedCitationCount: number;
  canonicalFingerprint: string;
  admittedAt: string;
  concurrencyVersion: number;
  idempotentReplay: boolean;
};

export type QuarantinedConcurrencyRecord = {
  id: string;
  articleId: string;
  rawSourceUrl: string;
  canonicalUrl: string | null;
  reason: SourceDedupConcurrencyErrorCode;
  actorRole: string;
  quarantinedAt: string;
};

export type ConcurrencyAuditRecord = {
  id: string;
  sequence: number;
  articleId: string;
  canonicalUrl: string | null;
  outcome: "ACCEPTED" | "QUARANTINED";
  reason?: SourceDedupConcurrencyErrorCode;
  concurrencyVersion: number;
  actorRole: string;
  recordedAt: string;
};

export type SourceDedupConcurrencyOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/dedup-engine/source-dedup-concurrency-guard";
  type: "den.news.source.concurrency_admitted.v1" | "den.news.source.quarantined.v1";
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};

export type TryAdmitSourceResult =
  | { ok: true; version: number }
  | { ok: false; reason: "DUPLICATE_URL" | "DUPLICATE_IDEMPOTENCY_KEY" | "VERSION_CONFLICT" };

export interface SourceDedupConcurrencyStorePort {
  getVersion(): number;
  findAdmittedByCanonicalUrl(canonicalUrl: string): Promise<AdmittedConcurrentSource | null>;
  findAdmittedByIdempotencyKey(idempotencyKey: string): Promise<AdmittedConcurrentSource | null>;
  tryAdmitSource(
    source: Omit<AdmittedConcurrentSource, "concurrencyVersion">,
    expectedUrlVersion: number,
  ): Promise<TryAdmitSourceResult>;
  listAdmittedSources(): Promise<AdmittedConcurrentSource[]>;
  saveQuarantinedRecord(record: QuarantinedConcurrencyRecord): Promise<void>;
  listQuarantinedRecords(): Promise<QuarantinedConcurrencyRecord[]>;
  saveAuditRecord(record: Omit<ConcurrencyAuditRecord, "sequence">): Promise<ConcurrencyAuditRecord>;
  listAuditRecords(): Promise<ConcurrencyAuditRecord[]>;
}

export interface SourceDedupConcurrencyOutboxPort {
  append(event: SourceDedupConcurrencyOutboxEvent): Promise<void>;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim().length === 0) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export function loadSourceDedupConcurrencyConfigFromEnv(
  envMap: Record<string, string | undefined> = process.env,
): SourceDedupConcurrencyConfig {
  const csv = envMap.DEN_DEDUP_CONCURRENCY_VERIFIED_DOMAINS_CSV;
  const parsedDomains = csv
    ? csv
        .split(",")
        .map((entry) => entry.trim().toLowerCase())
        .filter((entry) => entry.length > 0)
    : [];

  return {
    verifiedDomains:
      parsedDomains.length > 0
        ? parsedDomains
        : [...SOURCE_DEDUP_CONCURRENCY_DEFAULTS.verifiedDomains],
    allowHttp: String(envMap.DEN_DEDUP_CONCURRENCY_ALLOW_HTTP || "false").trim().toLowerCase() === "true",
    maxInFlight: parsePositiveInt(
      envMap.DEN_DEDUP_CONCURRENCY_MAX_IN_FLIGHT,
      SOURCE_DEDUP_CONCURRENCY_DEFAULTS.maxInFlight,
    ),
    lockTimeoutMs: parsePositiveInt(
      envMap.DEN_DEDUP_CONCURRENCY_LOCK_TIMEOUT_MS,
      SOURCE_DEDUP_CONCURRENCY_DEFAULTS.lockTimeoutMs,
    ),
    maxTitleLength: parsePositiveInt(
      envMap.DEN_DEDUP_CONCURRENCY_MAX_TITLE_LENGTH,
      SOURCE_DEDUP_CONCURRENCY_DEFAULTS.maxTitleLength,
    ),
    maxUrlLength: parsePositiveInt(
      envMap.DEN_DEDUP_CONCURRENCY_MAX_URL_LENGTH,
      SOURCE_DEDUP_CONCURRENCY_DEFAULTS.maxUrlLength,
    ),
    maxCitations: parsePositiveInt(
      envMap.DEN_DEDUP_CONCURRENCY_MAX_CITATIONS,
      SOURCE_DEDUP_CONCURRENCY_DEFAULTS.maxCitations,
    ),
  };
}

export function canonicalizeConcurrencySourceUrl(
  rawUrl: unknown,
  options: { allowHttp: boolean; maxUrlLength: number },
): string {
  if (typeof rawUrl !== "string") {
    throw new SourceDedupConcurrencyError("INVALID_SOURCE_URL", "URL must be a non-empty string.");
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > options.maxUrlLength || CONTROL_CHAR_REGEX.test(trimmed)) {
    throw new SourceDedupConcurrencyError("INVALID_SOURCE_URL", "URL is empty, oversized, or contains control characters.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SourceDedupConcurrencyError("INVALID_SOURCE_URL", "URL could not be parsed.");
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "https:" && !(options.allowHttp && protocol === "http:")) {
    throw new SourceDedupConcurrencyError("INVALID_SOURCE_URL", `Disallowed URL protocol '${protocol}'.`);
  }

  if (parsed.username || parsed.password) {
    throw new SourceDedupConcurrencyError("INVALID_SOURCE_URL", "Embedded credentials in URL are forbidden.");
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || !hostname.includes(".")) {
    throw new SourceDedupConcurrencyError("INVALID_SOURCE_URL", "URL must include a valid domain hostname.");
  }

  const keptParams: Array<[string, string]> = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith("utm_") || TRACKING_QUERY_PARAMS.has(lowerKey)) {
      continue;
    }
    keptParams.push([key, value]);
  }
  keptParams.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  const search =
    keptParams.length > 0
      ? `?${keptParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
      : "";

  let pathname = parsed.pathname.replace(/\/{2,}/g, "/");
  if (pathname.length > 1 && pathname.endsWith("/")) {
    pathname = pathname.slice(0, -1);
  }
  if (!pathname) {
    pathname = "/";
  }

  const portPart = parsed.port ? `:${parsed.port}` : "";
  return `${protocol}//${hostname}${portPart}${pathname}${search}`;
}

function isDomainVerified(hostname: string, verifiedDomains: ReadonlySet<string>): boolean {
  const lower = hostname.toLowerCase();
  if (verifiedDomains.has(lower)) return true;
  for (const allowed of verifiedDomains) {
    if (lower.endsWith(`.${allowed}`)) {
      return true;
    }
  }
  return false;
}

function hasForbiddenOwnKeys(obj: object): boolean {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return true;
  }
  return false;
}

function computeCanonicalFingerprint(canonicalUrl: string, canonicalCitations: string[]): string {
  const payload = JSON.stringify({ canonicalUrl, canonicalCitations });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

type LockWaiter = {
  resolve: (acquired: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
};

class KeyedLockManager {
  private readonly heldKeys = new Set<string>();
  private readonly queues = new Map<string, LockWaiter[]>();

  getActiveLockCount(): number {
    return this.heldKeys.size;
  }

  private async acquireOne(key: string, timeoutMs: number): Promise<{ wasContended: boolean }> {
    if (!this.heldKeys.has(key)) {
      this.heldKeys.add(key);
      return { wasContended: false };
    }

    const acquired = await new Promise<boolean>((resolve) => {
      const queue = this.queues.get(key) ?? [];
      const waiter: LockWaiter = {
        resolve,
        timer: setTimeout(() => {
          const currentQueue = this.queues.get(key);
          if (currentQueue) {
            const idx = currentQueue.indexOf(waiter);
            if (idx >= 0) currentQueue.splice(idx, 1);
            if (currentQueue.length === 0) this.queues.delete(key);
          }
          resolve(false);
        }, timeoutMs),
      };
      queue.push(waiter);
      this.queues.set(key, queue);
    });

    if (!acquired) {
      throw new SourceDedupConcurrencyError(
        "LOCK_ACQUISITION_TIMEOUT",
        `Timed out after ${timeoutMs}ms waiting for lock '${key}'.`,
      );
    }

    return { wasContended: true };
  }

  private releaseOne(key: string): void {
    const queue = this.queues.get(key);
    if (queue && queue.length > 0) {
      const next = queue.shift()!;
      clearTimeout(next.timer);
      if (queue.length === 0) {
        this.queues.delete(key);
      }
      next.resolve(true);
      return;
    }
    this.heldKeys.delete(key);
  }

  async acquireAll(
    rawKeys: string[],
    timeoutMs: number,
  ): Promise<{ release: () => void; contendedKeys: Set<string> }> {
    const sortedUniqueKeys = Array.from(new Set(rawKeys)).sort((a, b) => a.localeCompare(b));
    const acquiredKeys: string[] = [];
    const contendedKeys = new Set<string>();

    try {
      for (const key of sortedUniqueKeys) {
        const { wasContended } = await this.acquireOne(key, timeoutMs);
        acquiredKeys.push(key);
        if (wasContended) {
          contendedKeys.add(key);
        }
      }
    } catch (err) {
      for (let i = acquiredKeys.length - 1; i >= 0; i -= 1) {
        this.releaseOne(acquiredKeys[i]);
      }
      throw err;
    }

    let released = false;
    return {
      contendedKeys,
      release: () => {
        if (released) return;
        released = true;
        for (let i = acquiredKeys.length - 1; i >= 0; i -= 1) {
          this.releaseOne(acquiredKeys[i]);
        }
      },
    };
  }
}

export function createInMemorySourceDedupConcurrencyPorts(options?: {
  simulatedWriteDelayMs?: number;
  maxOutboxEvents?: number;
}): {
  store: SourceDedupConcurrencyStorePort;
  outbox: SourceDedupConcurrencyOutboxPort;
  outboxEvents: () => SourceDedupConcurrencyOutboxEvent[];
} {
  const simulatedWriteDelayMs = Math.max(0, options?.simulatedWriteDelayMs ?? 0);
  const maxOutboxEvents = options?.maxOutboxEvents ?? SOURCE_DEDUP_CONCURRENCY_DEFAULTS.maxOutboxEvents;

  const admittedByUrl = new Map<string, AdmittedConcurrentSource>();
  const admittedByIdem = new Map<string, AdmittedConcurrentSource>();
  const quarantined: QuarantinedConcurrencyRecord[] = [];
  const audits: ConcurrencyAuditRecord[] = [];
  const events: SourceDedupConcurrencyOutboxEvent[] = [];
  let version = 0;

  const store: SourceDedupConcurrencyStorePort = {
    getVersion(): number {
      return version;
    },
    async findAdmittedByCanonicalUrl(canonicalUrl: string): Promise<AdmittedConcurrentSource | null> {
      const found = admittedByUrl.get(canonicalUrl);
      return found ? { ...found, canonicalCitations: [...found.canonicalCitations] } : null;
    },
    async findAdmittedByIdempotencyKey(idempotencyKey: string): Promise<AdmittedConcurrentSource | null> {
      const found = admittedByIdem.get(idempotencyKey);
      return found ? { ...found, canonicalCitations: [...found.canonicalCitations] } : null;
    },
    async tryAdmitSource(
      source: Omit<AdmittedConcurrentSource, "concurrencyVersion">,
      expectedUrlVersion: number,
    ): Promise<TryAdmitSourceResult> {
      if (simulatedWriteDelayMs > 0) {
        await delay(simulatedWriteDelayMs);
      }
      const existingForUrl = admittedByUrl.get(source.canonicalUrl);
      const currentUrlVersion = existingForUrl ? existingForUrl.concurrencyVersion : 0;
      if (currentUrlVersion !== expectedUrlVersion) {
        return { ok: false, reason: "VERSION_CONFLICT" };
      }
      if (existingForUrl) {
        return { ok: false, reason: "DUPLICATE_URL" };
      }
      if (source.idempotencyKey && admittedByIdem.has(source.idempotencyKey)) {
        return { ok: false, reason: "DUPLICATE_IDEMPOTENCY_KEY" };
      }
      version += 1;
      const stored: AdmittedConcurrentSource = {
        ...source,
        canonicalCitations: [...source.canonicalCitations],
        concurrencyVersion: version,
      };
      admittedByUrl.set(stored.canonicalUrl, stored);
      if (stored.idempotencyKey) {
        admittedByIdem.set(stored.idempotencyKey, stored);
      }
      return { ok: true, version };
    },
    async listAdmittedSources(): Promise<AdmittedConcurrentSource[]> {
      return Array.from(admittedByUrl.values()).map((item) => ({
        ...item,
        canonicalCitations: [...item.canonicalCitations],
      }));
    },
    async saveQuarantinedRecord(record: QuarantinedConcurrencyRecord): Promise<void> {
      quarantined.push({ ...record });
    },
    async listQuarantinedRecords(): Promise<QuarantinedConcurrencyRecord[]> {
      return quarantined.map((item) => ({ ...item }));
    },
    async saveAuditRecord(record: Omit<ConcurrencyAuditRecord, "sequence">): Promise<ConcurrencyAuditRecord> {
      const saved: ConcurrencyAuditRecord = {
        ...record,
        sequence: audits.length + 1,
      };
      audits.push(saved);
      return { ...saved };
    },
    async listAuditRecords(): Promise<ConcurrencyAuditRecord[]> {
      return audits.map((item) => ({ ...item }));
    },
  };

  const outbox: SourceDedupConcurrencyOutboxPort = {
    async append(event: SourceDedupConcurrencyOutboxEvent): Promise<void> {
      events.push({ ...event, data: { ...event.data } });
      if (events.length > maxOutboxEvents) {
        events.shift();
      }
    },
  };

  return {
    store,
    outbox,
    outboxEvents: () => events.map((event) => ({ ...event, data: { ...event.data } })),
  };
}

type BoundaryValidationResult =
  | { ok: true; value: ValidatedConcurrentSubmission }
  | {
      ok: false;
      code: SourceDedupConcurrencyErrorCode;
      message: string;
      articleId: string;
      rawSourceUrl: string;
      canonicalUrl: string | null;
      actorRole: string;
    };

export class EvNewsSourceDedupConcurrencyGuardService {
  private readonly verifiedDomains: Set<string>;
  private readonly allowHttp: boolean;
  private readonly maxInFlight: number;
  private readonly lockTimeoutMs: number;
  private readonly maxTitleLength: number;
  private readonly maxUrlLength: number;
  private readonly maxCitations: number;
  private readonly now: () => Date;
  private readonly lockManager = new KeyedLockManager();
  private inFlightCount = 0;

  constructor(
    private readonly store: SourceDedupConcurrencyStorePort,
    private readonly outbox: SourceDedupConcurrencyOutboxPort,
    config?: Partial<SourceDedupConcurrencyConfig>,
  ) {
    const domains = config?.verifiedDomains ?? [...SOURCE_DEDUP_CONCURRENCY_DEFAULTS.verifiedDomains];
    this.verifiedDomains = new Set(domains.map((d) => d.trim().toLowerCase()).filter(Boolean));
    this.allowHttp = config?.allowHttp ?? SOURCE_DEDUP_CONCURRENCY_DEFAULTS.allowHttp;
    this.maxInFlight = Math.max(1, config?.maxInFlight ?? SOURCE_DEDUP_CONCURRENCY_DEFAULTS.maxInFlight);
    this.lockTimeoutMs = Math.max(1, config?.lockTimeoutMs ?? SOURCE_DEDUP_CONCURRENCY_DEFAULTS.lockTimeoutMs);
    this.maxTitleLength = Math.max(1, config?.maxTitleLength ?? SOURCE_DEDUP_CONCURRENCY_DEFAULTS.maxTitleLength);
    this.maxUrlLength = Math.max(32, config?.maxUrlLength ?? SOURCE_DEDUP_CONCURRENCY_DEFAULTS.maxUrlLength);
    this.maxCitations = Math.max(1, config?.maxCitations ?? SOURCE_DEDUP_CONCURRENCY_DEFAULTS.maxCitations);
    this.now = config?.now ?? (() => new Date());
  }

  getMetrics(): { inFlightCount: number; activeLockCount: number; maxInFlight: number } {
    return {
      inFlightCount: this.inFlightCount,
      activeLockCount: this.lockManager.getActiveLockCount(),
      maxInFlight: this.maxInFlight,
    };
  }

  private validatePayloadBoundary(raw: unknown): BoundaryValidationResult {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || hasForbiddenOwnKeys(raw)) {
      return {
        ok: false,
        code: "MALFORMED_PAYLOAD",
        message: "Submission payload must be a plain object without forbidden keys.",
        articleId: "unknown",
        rawSourceUrl: "",
        canonicalUrl: null,
        actorRole: "unknown-role",
      };
    }

    const record = raw as Record<string, unknown>;
    const actorRole =
      typeof record.actorRole === "string" && record.actorRole.trim().length > 0
        ? record.actorRole.trim()
        : "unknown-role";
    const rawArticleId = typeof record.articleId === "string" ? record.articleId.trim() : "";
    const rawSourceUrl = typeof record.sourceUrl === "string" ? record.sourceUrl.trim() : "";

    if (!SAFE_ARTICLE_ID_REGEX.test(rawArticleId)) {
      return {
        ok: false,
        code: "INVALID_ARTICLE_ID",
        message: "articleId must match safe alphanumeric identifier pattern.",
        articleId: rawArticleId || "unknown",
        rawSourceUrl,
        canonicalUrl: null,
        actorRole,
      };
    }

    let idempotencyKey: string | null = null;
    if (record.idempotencyKey !== undefined && record.idempotencyKey !== null) {
      if (typeof record.idempotencyKey !== "string" || !SAFE_ARTICLE_ID_REGEX.test(record.idempotencyKey.trim())) {
        return {
          ok: false,
          code: "MALFORMED_PAYLOAD",
          message: "idempotencyKey must match safe identifier pattern when provided.",
          articleId: rawArticleId,
          rawSourceUrl,
          canonicalUrl: null,
          actorRole,
        };
      }
      idempotencyKey = record.idempotencyKey.trim();
    }

    const rawTitle = typeof record.title === "string" ? record.title.trim() : "";
    if (
      rawTitle.length === 0 ||
      rawTitle.length > this.maxTitleLength ||
      CONTROL_CHAR_REGEX.test(rawTitle) ||
      UNSAFE_MARKUP_REGEX.test(rawTitle)
    ) {
      return {
        ok: false,
        code: "INVALID_TITLE",
        message: "Title is empty, oversized, or contains unsafe markup/control characters.",
        articleId: rawArticleId,
        rawSourceUrl,
        canonicalUrl: null,
        actorRole,
      };
    }

    let canonicalUrl: string;
    try {
      canonicalUrl = canonicalizeConcurrencySourceUrl(rawSourceUrl, {
        allowHttp: this.allowHttp,
        maxUrlLength: this.maxUrlLength,
      });
    } catch (err) {
      return {
        ok: false,
        code: "INVALID_SOURCE_URL",
        message: err instanceof Error ? err.message : "Invalid source URL.",
        articleId: rawArticleId,
        rawSourceUrl,
        canonicalUrl: null,
        actorRole,
      };
    }

    const sourceHost = new URL(canonicalUrl).hostname;
    if (!isDomainVerified(sourceHost, this.verifiedDomains)) {
      return {
        ok: false,
        code: "UNVERIFIED_SOURCE_DOMAIN",
        message: `Source domain '${sourceHost}' is not in the verified domain allowlist.`,
        articleId: rawArticleId,
        rawSourceUrl,
        canonicalUrl,
        actorRole,
      };
    }

    if (
      !Array.isArray(record.citations) ||
      record.citations.length === 0 ||
      record.citations.length > this.maxCitations
    ) {
      return {
        ok: false,
        code: "INVALID_CITATIONS",
        message: `Citations must be a non-empty array with at most ${this.maxCitations} entries.`,
        articleId: rawArticleId,
        rawSourceUrl,
        canonicalUrl,
        actorRole,
      };
    }

    const canonicalCitationSet = new Set<string>();
    for (const rawCitation of record.citations) {
      let canonicalCitation: string;
      try {
        canonicalCitation = canonicalizeConcurrencySourceUrl(rawCitation, {
          allowHttp: this.allowHttp,
          maxUrlLength: this.maxUrlLength,
        });
      } catch {
        return {
          ok: false,
          code: "INVALID_CITATIONS",
          message: "One or more citation URLs are invalid.",
          articleId: rawArticleId,
          rawSourceUrl,
          canonicalUrl,
          actorRole,
        };
      }
      const citationHost = new URL(canonicalCitation).hostname;
      if (!isDomainVerified(citationHost, this.verifiedDomains)) {
        return {
          ok: false,
          code: "UNVERIFIED_CITATION_DOMAIN",
          message: `Citation domain '${citationHost}' is not in the verified domain allowlist.`,
          articleId: rawArticleId,
          rawSourceUrl,
          canonicalUrl,
          actorRole,
        };
      }
      canonicalCitationSet.add(canonicalCitation);
    }

    const canonicalCitations = Array.from(canonicalCitationSet).sort((a, b) => a.localeCompare(b));
    const canonicalFingerprint = computeCanonicalFingerprint(canonicalUrl, canonicalCitations);

    return {
      ok: true,
      value: {
        articleId: rawArticleId,
        idempotencyKey,
        title: rawTitle,
        canonicalUrl,
        canonicalCitations,
        actorRole,
        canonicalFingerprint,
      },
    };
  }

  private async recordQuarantine(args: {
    articleId: string;
    rawSourceUrl: string;
    canonicalUrl: string | null;
    reason: SourceDedupConcurrencyErrorCode;
    message: string;
    actorRole: string;
    nowIso: string;
  }): Promise<never> {
    const version = this.store.getVersion();
    await this.store.saveQuarantinedRecord({
      id: crypto.randomUUID(),
      articleId: args.articleId,
      rawSourceUrl: args.rawSourceUrl,
      canonicalUrl: args.canonicalUrl,
      reason: args.reason,
      actorRole: args.actorRole,
      quarantinedAt: args.nowIso,
    });
    await this.store.saveAuditRecord({
      id: crypto.randomUUID(),
      articleId: args.articleId,
      canonicalUrl: args.canonicalUrl,
      outcome: "QUARANTINED",
      reason: args.reason,
      concurrencyVersion: version,
      actorRole: args.actorRole,
      recordedAt: args.nowIso,
    });
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/dedup-engine/source-dedup-concurrency-guard",
      type: "den.news.source.quarantined.v1",
      subject: args.articleId,
      time: args.nowIso,
      datacontenttype: "application/json",
      data: {
        articleId: args.articleId,
        canonicalUrl: args.canonicalUrl,
        reason: args.reason,
        concurrencyVersion: version,
        actorRole: args.actorRole,
      },
    });
    throw new SourceDedupConcurrencyError(args.reason, args.message, args.articleId);
  }

  async admitSubmission(rawPayload: unknown): Promise<ConcurrentSourceSubmissionResult> {
    const nowIso = this.now().toISOString();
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

    const item = boundary.value;
    if (this.inFlightCount >= this.maxInFlight) {
      return this.recordQuarantine({
        articleId: item.articleId,
        rawSourceUrl: item.canonicalUrl,
        canonicalUrl: item.canonicalUrl,
        reason: "CONCURRENCY_LIMIT_EXCEEDED",
        message: `Concurrency bulkhead limit (${this.maxInFlight}) exceeded.`,
        actorRole: item.actorRole,
        nowIso,
      });
    }

    this.inFlightCount += 1;
    const lockKeys = [`url:${item.canonicalUrl}`];
    if (item.idempotencyKey) {
      lockKeys.push(`idem:${item.idempotencyKey}`);
    }

    let lockHandle: { release: () => void; contendedKeys: Set<string> } | null = null;
    try {
      try {
        lockHandle = await this.lockManager.acquireAll(lockKeys, this.lockTimeoutMs);
      } catch (err) {
        if (err instanceof SourceDedupConcurrencyError && err.code === "LOCK_ACQUISITION_TIMEOUT") {
          return await this.recordQuarantine({
            articleId: item.articleId,
            rawSourceUrl: item.canonicalUrl,
            canonicalUrl: item.canonicalUrl,
            reason: "LOCK_ACQUISITION_TIMEOUT",
            message: err.message,
            actorRole: item.actorRole,
            nowIso,
          });
        }
        throw err;
      }

      if (item.idempotencyKey) {
        const existingByKey = await this.store.findAdmittedByIdempotencyKey(item.idempotencyKey);
        if (existingByKey) {
          if (
            existingByKey.canonicalUrl === item.canonicalUrl &&
            existingByKey.canonicalFingerprint === item.canonicalFingerprint
          ) {
            return {
              articleId: existingByKey.articleId,
              idempotencyKey: existingByKey.idempotencyKey,
              title: existingByKey.title,
              canonicalUrl: existingByKey.canonicalUrl,
              canonicalCitations: existingByKey.canonicalCitations,
              verifiedCitationCount: existingByKey.canonicalCitations.length,
              canonicalFingerprint: existingByKey.canonicalFingerprint,
              admittedAt: existingByKey.admittedAt,
              concurrencyVersion: existingByKey.concurrencyVersion,
              idempotentReplay: true,
            };
          }
          return await this.recordQuarantine({
            articleId: item.articleId,
            rawSourceUrl: item.canonicalUrl,
            canonicalUrl: item.canonicalUrl,
            reason: "IDEMPOTENCY_KEY_CONFLICT",
            message: `Idempotency key '${item.idempotencyKey}' already bound to a different canonical source.`,
            actorRole: item.actorRole,
            nowIso,
          });
        }
      }

      const existingByUrl = await this.store.findAdmittedByCanonicalUrl(item.canonicalUrl);
      if (existingByUrl) {
        const urlContended = lockHandle.contendedKeys.has(`url:${item.canonicalUrl}`);
        const code: SourceDedupConcurrencyErrorCode = urlContended
          ? "CONCURRENT_DUPLICATE_SOURCE_URL"
          : "DUPLICATE_SOURCE_URL";
        return await this.recordQuarantine({
          articleId: item.articleId,
          rawSourceUrl: item.canonicalUrl,
          canonicalUrl: item.canonicalUrl,
          reason: code,
          message: `Canonical URL '${item.canonicalUrl}' was already admitted.`,
          actorRole: item.actorRole,
          nowIso,
        });
      }

      const admitOutcome = await this.store.tryAdmitSource(
        {
          articleId: item.articleId,
          idempotencyKey: item.idempotencyKey,
          title: item.title,
          canonicalUrl: item.canonicalUrl,
          canonicalCitations: item.canonicalCitations,
          canonicalFingerprint: item.canonicalFingerprint,
          actorRole: item.actorRole,
          admittedAt: nowIso,
        },
        0,
      );

      if (!admitOutcome.ok) {
        const code: SourceDedupConcurrencyErrorCode =
          admitOutcome.reason === "DUPLICATE_URL"
            ? "CONCURRENT_DUPLICATE_SOURCE_URL"
            : admitOutcome.reason === "DUPLICATE_IDEMPOTENCY_KEY"
              ? "IDEMPOTENCY_KEY_CONFLICT"
              : "CONCURRENT_WRITE_CONFLICT";
        return await this.recordQuarantine({
          articleId: item.articleId,
          rawSourceUrl: item.canonicalUrl,
          canonicalUrl: item.canonicalUrl,
          reason: code,
          message: `Store rejected concurrent admission with reason '${admitOutcome.reason}'.`,
          actorRole: item.actorRole,
          nowIso,
        });
      }

      await this.store.saveAuditRecord({
        id: crypto.randomUUID(),
        articleId: item.articleId,
        canonicalUrl: item.canonicalUrl,
        outcome: "ACCEPTED",
        concurrencyVersion: admitOutcome.version,
        actorRole: item.actorRole,
        recordedAt: nowIso,
      });

      await this.outbox.append({
        specversion: "1.0",
        id: crypto.randomUUID(),
        source: "/den/services/dedup-engine/source-dedup-concurrency-guard",
        type: "den.news.source.concurrency_admitted.v1",
        subject: item.articleId,
        time: nowIso,
        datacontenttype: "application/json",
        data: {
          articleId: item.articleId,
          canonicalUrl: item.canonicalUrl,
          verifiedCitationCount: item.canonicalCitations.length,
          canonicalFingerprint: item.canonicalFingerprint,
          concurrencyVersion: admitOutcome.version,
          actorRole: item.actorRole,
        },
      });

      return {
        articleId: item.articleId,
        idempotencyKey: item.idempotencyKey,
        title: item.title,
        canonicalUrl: item.canonicalUrl,
        canonicalCitations: item.canonicalCitations,
        verifiedCitationCount: item.canonicalCitations.length,
        canonicalFingerprint: item.canonicalFingerprint,
        admittedAt: nowIso,
        concurrencyVersion: admitOutcome.version,
        idempotentReplay: false,
      };
    } finally {
      if (lockHandle) {
        lockHandle.release();
      }
      this.inFlightCount -= 1;
    }
  }

  async admitBatchAtomically(rawPayloads: unknown[]): Promise<ConcurrentSourceSubmissionResult[]> {
    const nowIso = this.now().toISOString();
    if (!Array.isArray(rawPayloads) || rawPayloads.length === 0) {
      return this.recordQuarantine({
        articleId: "batch",
        rawSourceUrl: "",
        canonicalUrl: null,
        reason: "MALFORMED_PAYLOAD",
        message: "Batch submission must be a non-empty array.",
        actorRole: "unknown-role",
        nowIso,
      });
    }

    if (this.inFlightCount >= this.maxInFlight) {
      return this.recordQuarantine({
        articleId: "batch",
        rawSourceUrl: "",
        canonicalUrl: null,
        reason: "CONCURRENCY_LIMIT_EXCEEDED",
        message: `Concurrency bulkhead limit (${this.maxInFlight}) exceeded.`,
        actorRole: "unknown-role",
        nowIso,
      });
    }

    // Phase 1: Validate every item and check intra-batch duplicates before acquiring locks
    const validatedItems: ValidatedConcurrentSubmission[] = [];
    const seenUrls = new Set<string>();
    const seenIdemKeys = new Set<string>();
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
      if (seenUrls.has(item.canonicalUrl)) {
        return this.recordQuarantine({
          articleId: item.articleId,
          rawSourceUrl: item.canonicalUrl,
          canonicalUrl: item.canonicalUrl,
          reason: "DUPLICATE_SOURCE_URL",
          message: `Duplicate canonical URL '${item.canonicalUrl}' within batch.`,
          actorRole: item.actorRole,
          nowIso,
        });
      }
      if (item.idempotencyKey && seenIdemKeys.has(item.idempotencyKey)) {
        return this.recordQuarantine({
          articleId: item.articleId,
          rawSourceUrl: item.canonicalUrl,
          canonicalUrl: item.canonicalUrl,
          reason: "IDEMPOTENCY_KEY_CONFLICT",
          message: `Duplicate idempotencyKey '${item.idempotencyKey}' within batch.`,
          actorRole: item.actorRole,
          nowIso,
        });
      }
      seenUrls.add(item.canonicalUrl);
      if (item.idempotencyKey) seenIdemKeys.add(item.idempotencyKey);
      validatedItems.push(item);
    }

    this.inFlightCount += 1;
    const lockKeys: string[] = [];
    for (const item of validatedItems) {
      lockKeys.push(`url:${item.canonicalUrl}`);
      if (item.idempotencyKey) {
        lockKeys.push(`idem:${item.idempotencyKey}`);
      }
    }

    let lockHandle: { release: () => void; contendedKeys: Set<string> } | null = null;
    try {
      try {
        lockHandle = await this.lockManager.acquireAll(lockKeys, this.lockTimeoutMs);
      } catch (err) {
        if (err instanceof SourceDedupConcurrencyError && err.code === "LOCK_ACQUISITION_TIMEOUT") {
          const first = validatedItems[0];
          return await this.recordQuarantine({
            articleId: first.articleId,
            rawSourceUrl: first.canonicalUrl,
            canonicalUrl: first.canonicalUrl,
            reason: "LOCK_ACQUISITION_TIMEOUT",
            message: err.message,
            actorRole: first.actorRole,
            nowIso,
          });
        }
        throw err;
      }

      // Phase 2: Under all sorted locks, verify zero conflicts before writing anything
      for (const item of validatedItems) {
        const existingByUrl = await this.store.findAdmittedByCanonicalUrl(item.canonicalUrl);
        if (existingByUrl) {
          const contended = lockHandle.contendedKeys.has(`url:${item.canonicalUrl}`);
          return await this.recordQuarantine({
            articleId: item.articleId,
            rawSourceUrl: item.canonicalUrl,
            canonicalUrl: item.canonicalUrl,
            reason: contended ? "CONCURRENT_DUPLICATE_SOURCE_URL" : "DUPLICATE_SOURCE_URL",
            message: `Canonical URL '${item.canonicalUrl}' already admitted.`,
            actorRole: item.actorRole,
            nowIso,
          });
        }
        if (item.idempotencyKey) {
          const existingByKey = await this.store.findAdmittedByIdempotencyKey(item.idempotencyKey);
          if (existingByKey) {
            return await this.recordQuarantine({
              articleId: item.articleId,
              rawSourceUrl: item.canonicalUrl,
              canonicalUrl: item.canonicalUrl,
              reason: "IDEMPOTENCY_KEY_CONFLICT",
              message: `Idempotency key '${item.idempotencyKey}' already admitted.`,
              actorRole: item.actorRole,
              nowIso,
            });
          }
        }
      }

      // Phase 3: Commit all items atomically
      const results: ConcurrentSourceSubmissionResult[] = [];
      for (const item of validatedItems) {
        const admitOutcome = await this.store.tryAdmitSource(
          {
            articleId: item.articleId,
            idempotencyKey: item.idempotencyKey,
            title: item.title,
            canonicalUrl: item.canonicalUrl,
            canonicalCitations: item.canonicalCitations,
            canonicalFingerprint: item.canonicalFingerprint,
            actorRole: item.actorRole,
            admittedAt: nowIso,
          },
          0,
        );
        if (!admitOutcome.ok) {
          return await this.recordQuarantine({
            articleId: item.articleId,
            rawSourceUrl: item.canonicalUrl,
            canonicalUrl: item.canonicalUrl,
            reason: "CONCURRENT_WRITE_CONFLICT",
            message: `Store rejected batch admission with reason '${admitOutcome.reason}'.`,
            actorRole: item.actorRole,
            nowIso,
          });
        }

        await this.store.saveAuditRecord({
          id: crypto.randomUUID(),
          articleId: item.articleId,
          canonicalUrl: item.canonicalUrl,
          outcome: "ACCEPTED",
          concurrencyVersion: admitOutcome.version,
          actorRole: item.actorRole,
          recordedAt: nowIso,
        });

        await this.outbox.append({
          specversion: "1.0",
          id: crypto.randomUUID(),
          source: "/den/services/dedup-engine/source-dedup-concurrency-guard",
          type: "den.news.source.concurrency_admitted.v1",
          subject: item.articleId,
          time: nowIso,
          datacontenttype: "application/json",
          data: {
            articleId: item.articleId,
            canonicalUrl: item.canonicalUrl,
            verifiedCitationCount: item.canonicalCitations.length,
            canonicalFingerprint: item.canonicalFingerprint,
            concurrencyVersion: admitOutcome.version,
            actorRole: item.actorRole,
          },
        });

        results.push({
          articleId: item.articleId,
          idempotencyKey: item.idempotencyKey,
          title: item.title,
          canonicalUrl: item.canonicalUrl,
          canonicalCitations: item.canonicalCitations,
          verifiedCitationCount: item.canonicalCitations.length,
          canonicalFingerprint: item.canonicalFingerprint,
          admittedAt: nowIso,
          concurrencyVersion: admitOutcome.version,
          idempotentReplay: false,
        });
      }

      return results;
    } finally {
      if (lockHandle) {
        lockHandle.release();
      }
      this.inFlightCount -= 1;
    }
  }
}
