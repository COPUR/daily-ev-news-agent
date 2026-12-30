import crypto from "node:crypto";

export const FRESHNESS_SLA_AUDIT_DEFAULTS = {
  freshnessWindowHours: 24,
  maxFutureSkewMinutes: 15,
  maxChainEntries: 2048,
  maxOutboxEvents: 512,
} as const;

const GENESIS_HASH = "0".repeat(64);

export type FreshnessDigestLifecycleState =
  | "EVALUATING"
  | "SELECTED"
  | "SUPPRESSED"
  | "PUBLISHED";

export type FeedFreshnessAuditErrorCode =
  | "INVALID_ACTOR"
  | "EMPTY_DIGEST"
  | "MISSING_ARTICLE_ID"
  | "MISSING_TIMESTAMP"
  | "INVALID_TIMESTAMP"
  | "STALE_ARTICLE"
  | "FUTURE_TIMESTAMP"
  | "DIGEST_NOT_FOUND"
  | "INVALID_STATE_TRANSITION"
  | "AUDIT_CHAIN_TAMPERED";

export class FeedFreshnessSlaAuditError extends Error {
  constructor(
    public readonly code: FeedFreshnessAuditErrorCode,
    message: string,
    public readonly subjectId?: string,
  ) {
    super(message);
    this.name = "FeedFreshnessSlaAuditError";
  }
}

export type AuditedFreshnessArticleCandidate = {
  articleId: string;
  title: string;
  sourceUrl: string;
  publishedAt?: string | null;
};

export type AuditedFreshDigestRequest = {
  digestId: string;
  actorRole: string;
  correlationId?: string;
  articles: AuditedFreshnessArticleCandidate[];
};

export type AuditedFreshDigestResult = {
  digestId: string;
  state: FreshnessDigestLifecycleState;
  selectedCount: number;
  selectedArticleIds: string[];
  auditEntryHash: string;
  sequence: number;
  evaluatedAt: string;
};

export type AuditedDigestRecord = {
  digestId: string;
  state: FreshnessDigestLifecycleState;
  articleIds: string[];
  reason?: FeedFreshnessAuditErrorCode;
  createdAt: string;
  updatedAt: string;
};

export type AuditedStaleSuppressionTelemetryRecord = {
  id: string;
  digestId: string;
  articleId: string;
  sourceUrl: string;
  publishedAt: string | null;
  ageMinutes: number | null;
  slaWindowMinutes: number;
  reason: FeedFreshnessAuditErrorCode;
  actorRole: string;
  correlationId: string;
  suppressedAt: string;
};

export type AuditedFilterFreshResult = {
  digestId: string;
  fresh: AuditedFreshnessArticleCandidate[];
  suppressed: AuditedStaleSuppressionTelemetryRecord[];
  auditEntryHash: string;
  sequence: number;
};

export type FreshnessSlaAuditEntry = {
  id: string;
  sequence: number;
  prevHash: string;
  entryHash: string;
  digestId: string;
  fromState: FreshnessDigestLifecycleState;
  toState: FreshnessDigestLifecycleState;
  decision: "SELECTED" | "SUPPRESSED" | "FILTERED" | "TRANSITIONED";
  actorRole: string;
  articleCount: number;
  reason: string;
  correlationId: string;
  recordedAt: string;
};

export type FreshnessDigestTransitionRequest = {
  digestId: string;
  targetState: FreshnessDigestLifecycleState;
  actorRole: string;
  correlationId?: string;
  justification?: string;
};

export type FreshnessAuditChainVerificationResult = {
  valid: boolean;
  checkedCount: number;
  brokenAtSequence?: number;
  reason?: string;
};

export type FreshnessSlaAuditOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/freshness-sla-audit-trail-guard";
  type:
    | "den.news.freshness_sla.audit_selected.v1"
    | "den.news.article.stale_suppressed.v1"
    | "den.news.freshness_sla.state_transitioned.v1";
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};

export interface FreshnessSlaAuditStorePort {
  findDigestById(digestId: string): Promise<AuditedDigestRecord | null>;
  saveDigest(record: AuditedDigestRecord): Promise<void>;
  commitSelectedArticles(articles: AuditedFreshnessArticleCandidate[]): Promise<void>;
  listSelectedArticles(): Promise<AuditedFreshnessArticleCandidate[]>;
  saveSuppressionTelemetry(record: AuditedStaleSuppressionTelemetryRecord): Promise<void>;
  listSuppressionTelemetry(): Promise<AuditedStaleSuppressionTelemetryRecord[]>;
  appendAuditEntry(entry: FreshnessSlaAuditEntry): Promise<void>;
  listAuditEntries(): Promise<FreshnessSlaAuditEntry[]>;
  getLastAuditEntry(): Promise<FreshnessSlaAuditEntry | null>;
}

export interface FreshnessSlaAuditOutboxPort {
  append(event: FreshnessSlaAuditOutboxEvent): Promise<void>;
}

function parseEnvNumber(raw: string | undefined): number {
  if (typeof raw !== "string") return Number.NaN;
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  return Number(trimmed);
}

export function parseFreshnessSlaAuditConfig(
  overrides: {
    freshnessWindowHours?: number;
    maxFutureSkewMinutes?: number;
    maxChainEntries?: number;
  } = {},
  envSource: Record<string, string | undefined> = process.env,
): {
  freshnessWindowHours: number;
  maxFutureSkewMinutes: number;
  maxChainEntries: number;
} {
  const envHours = parseEnvNumber(envSource.DEN_FEED_FRESHNESS_AUDIT_SLA_HOURS);
  const freshnessWindowHours =
    typeof overrides.freshnessWindowHours === "number" &&
    Number.isFinite(overrides.freshnessWindowHours) &&
    overrides.freshnessWindowHours > 0
      ? overrides.freshnessWindowHours
      : Number.isFinite(envHours) && envHours > 0
        ? envHours
        : FRESHNESS_SLA_AUDIT_DEFAULTS.freshnessWindowHours;

  const envSkew = parseEnvNumber(envSource.DEN_FEED_FRESHNESS_AUDIT_MAX_FUTURE_SKEW_MINUTES);
  const maxFutureSkewMinutes =
    typeof overrides.maxFutureSkewMinutes === "number" &&
    Number.isFinite(overrides.maxFutureSkewMinutes) &&
    overrides.maxFutureSkewMinutes >= 0
      ? overrides.maxFutureSkewMinutes
      : Number.isFinite(envSkew) && envSkew >= 0
        ? envSkew
        : FRESHNESS_SLA_AUDIT_DEFAULTS.maxFutureSkewMinutes;

  const envMaxChain = parseEnvNumber(envSource.DEN_FEED_FRESHNESS_AUDIT_MAX_CHAIN_ENTRIES);
  const maxChainEntries =
    typeof overrides.maxChainEntries === "number" &&
    Number.isFinite(overrides.maxChainEntries) &&
    overrides.maxChainEntries >= 1
      ? Math.floor(overrides.maxChainEntries)
      : Number.isFinite(envMaxChain) && envMaxChain >= 1
        ? Math.floor(envMaxChain)
        : FRESHNESS_SLA_AUDIT_DEFAULTS.maxChainEntries;

  return { freshnessWindowHours, maxFutureSkewMinutes, maxChainEntries };
}

export function computeFreshnessAuditEntryHash(
  entry: Omit<FreshnessSlaAuditEntry, "entryHash">,
): string {
  const payload = JSON.stringify({
    id: entry.id,
    sequence: entry.sequence,
    prevHash: entry.prevHash,
    digestId: entry.digestId,
    fromState: entry.fromState,
    toState: entry.toState,
    decision: entry.decision,
    actorRole: entry.actorRole,
    articleCount: entry.articleCount,
    reason: entry.reason,
    correlationId: entry.correlationId,
    recordedAt: entry.recordedAt,
  });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

export function createInMemoryFreshnessSlaAuditPorts() {
  const digests = new Map<string, AuditedDigestRecord>();
  const selected: AuditedFreshnessArticleCandidate[] = [];
  const telemetry: AuditedStaleSuppressionTelemetryRecord[] = [];
  const auditEntries: FreshnessSlaAuditEntry[] = [];
  const events: FreshnessSlaAuditOutboxEvent[] = [];

  const store: FreshnessSlaAuditStorePort = {
    async findDigestById(digestId) {
      const found = digests.get(digestId);
      return found ? structuredClone(found) : null;
    },
    async saveDigest(record) {
      digests.set(record.digestId, structuredClone(record));
    },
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
    async appendAuditEntry(entry) {
      auditEntries.push(structuredClone(entry));
    },
    async listAuditEntries() {
      return auditEntries.map((entry) => structuredClone(entry));
    },
    async getLastAuditEntry() {
      const last = auditEntries[auditEntries.length - 1];
      return last ? structuredClone(last) : null;
    },
  };

  const outbox: FreshnessSlaAuditOutboxPort = {
    async append(event) {
      if (events.length >= FRESHNESS_SLA_AUDIT_DEFAULTS.maxOutboxEvents) {
        events.shift();
      }
      events.push(structuredClone(event));
    },
  };

  return {
    store,
    outbox,
    outboxEvents: () => events.map((event) => structuredClone(event)),
    tamperAuditEntryForTest: (index: number, patch: Partial<FreshnessSlaAuditEntry>) => {
      if (index >= 0 && index < auditEntries.length) {
        auditEntries[index] = { ...auditEntries[index], ...patch };
      }
    },
  };
}

export class EvNewsFeedFreshnessSlaAuditTrailGuardService {
  private readonly freshnessWindowMs: number;
  private readonly maxFutureSkewMs: number;
  private readonly slaWindowMinutes: number;
  private readonly maxChainEntries: number;

  constructor(
    private readonly store: FreshnessSlaAuditStorePort,
    private readonly outbox: FreshnessSlaAuditOutboxPort,
    private readonly options: {
      freshnessWindowHours?: number;
      maxFutureSkewMinutes?: number;
      maxChainEntries?: number;
      now?: () => Date;
      envSource?: Record<string, string | undefined>;
    } = {},
  ) {
    const cfg = parseFreshnessSlaAuditConfig(
      {
        freshnessWindowHours: options.freshnessWindowHours,
        maxFutureSkewMinutes: options.maxFutureSkewMinutes,
        maxChainEntries: options.maxChainEntries,
      },
      options.envSource,
    );
    this.freshnessWindowMs = cfg.freshnessWindowHours * 60 * 60 * 1000;
    this.maxFutureSkewMs = cfg.maxFutureSkewMinutes * 60 * 1000;
    this.slaWindowMinutes = Math.round(cfg.freshnessWindowHours * 60);
    this.maxChainEntries = cfg.maxChainEntries;
  }

  private currentDate(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private evaluateArticle(
    article: AuditedFreshnessArticleCandidate,
    nowMs: number,
  ):
    | { ok: true; ageMinutes: number }
    | { ok: false; reason: FeedFreshnessAuditErrorCode; message: string; ageMinutes: number | null } {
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

  private async appendChainedAuditEntry(params: {
    digestId: string;
    fromState: FreshnessDigestLifecycleState;
    toState: FreshnessDigestLifecycleState;
    decision: FreshnessSlaAuditEntry["decision"];
    actorRole: string;
    articleCount: number;
    reason: string;
    correlationId: string;
    recordedAt: string;
  }): Promise<FreshnessSlaAuditEntry> {
    const last = await this.store.getLastAuditEntry();
    const sequence = last ? last.sequence + 1 : 1;
    if (sequence > this.maxChainEntries) {
      throw new FeedFreshnessSlaAuditError(
        "AUDIT_CHAIN_TAMPERED",
        `Freshness audit chain exceeded configured capacity (${this.maxChainEntries}).`,
        params.digestId,
      );
    }
    const prevHash = last ? last.entryHash : GENESIS_HASH;
    const base: Omit<FreshnessSlaAuditEntry, "entryHash"> = {
      id: crypto.randomUUID(),
      sequence,
      prevHash,
      digestId: params.digestId,
      fromState: params.fromState,
      toState: params.toState,
      decision: params.decision,
      actorRole: params.actorRole,
      articleCount: params.articleCount,
      reason: params.reason,
      correlationId: params.correlationId,
      recordedAt: params.recordedAt,
    };
    const entry: FreshnessSlaAuditEntry = {
      ...base,
      entryHash: computeFreshnessAuditEntryHash(base),
    };
    await this.store.appendAuditEntry(entry);
    return entry;
  }

  private async recordSuppressionTelemetry(params: {
    digestId: string;
    article: AuditedFreshnessArticleCandidate;
    reason: FeedFreshnessAuditErrorCode;
    ageMinutes: number | null;
    actorRole: string;
    correlationId: string;
    nowIso: string;
  }): Promise<AuditedStaleSuppressionTelemetryRecord> {
    const normalizedArticleId = String(params.article.articleId || "").trim() || "unknown-article";
    const record: AuditedStaleSuppressionTelemetryRecord = {
      id: crypto.randomUUID(),
      digestId: params.digestId,
      articleId: normalizedArticleId,
      sourceUrl: params.article.sourceUrl,
      publishedAt: params.article.publishedAt ?? null,
      ageMinutes: params.ageMinutes,
      slaWindowMinutes: this.slaWindowMinutes,
      reason: params.reason,
      actorRole: params.actorRole,
      correlationId: params.correlationId,
      suppressedAt: params.nowIso,
    };
    await this.store.saveSuppressionTelemetry(record);
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/freshness-sla-audit-trail-guard",
      type: "den.news.article.stale_suppressed.v1",
      subject: `${params.digestId}:${normalizedArticleId}`,
      time: params.nowIso,
      datacontenttype: "application/json",
      data: {
        digestId: params.digestId,
        articleId: normalizedArticleId,
        sourceUrl: params.article.sourceUrl,
        publishedAt: params.article.publishedAt ?? null,
        ageMinutes: params.ageMinutes,
        slaWindowMinutes: this.slaWindowMinutes,
        reason: params.reason,
        actorRole: params.actorRole,
        correlationId: params.correlationId,
      },
    });
    return record;
  }

  async evaluateAndAuditFreshDigest(
    request: AuditedFreshDigestRequest,
  ): Promise<AuditedFreshDigestResult> {
    const actorRole = String(request.actorRole || "").trim();
    if (!actorRole) {
      throw new FeedFreshnessSlaAuditError("INVALID_ACTOR", "Request must include a non-empty actorRole.");
    }
    const digestId = String(request.digestId || "").trim();
    if (!digestId || !Array.isArray(request.articles) || request.articles.length === 0) {
      throw new FeedFreshnessSlaAuditError(
        "EMPTY_DIGEST",
        "Digest must include a non-empty digestId and at least one article.",
      );
    }

    const correlationId = String(request.correlationId || "").trim() || crypto.randomUUID();
    const now = this.currentDate();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    const normalizedArticles: AuditedFreshnessArticleCandidate[] = [];
    for (const article of request.articles) {
      const check = this.evaluateArticle(article, nowMs);
      if (!check.ok) {
        await this.recordSuppressionTelemetry({
          digestId,
          article,
          reason: check.reason,
          ageMinutes: check.ageMinutes,
          actorRole,
          correlationId,
          nowIso,
        });
        await this.store.saveDigest({
          digestId,
          state: "SUPPRESSED",
          articleIds: request.articles.map((a) => String(a.articleId || "").trim() || "unknown-article"),
          reason: check.reason,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        await this.appendChainedAuditEntry({
          digestId,
          fromState: "EVALUATING",
          toState: "SUPPRESSED",
          decision: "SUPPRESSED",
          actorRole,
          articleCount: request.articles.length,
          reason: check.reason,
          correlationId,
          recordedAt: nowIso,
        });
        throw new FeedFreshnessSlaAuditError(
          check.reason,
          check.message,
          String(article.articleId || "").trim() || undefined,
        );
      }
      normalizedArticles.push(structuredClone({ ...article, articleId: article.articleId.trim() }));
    }

    const selectedArticleIds = normalizedArticles.map((article) => article.articleId);
    await this.store.commitSelectedArticles(normalizedArticles);
    await this.store.saveDigest({
      digestId,
      state: "SELECTED",
      articleIds: selectedArticleIds,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const entry = await this.appendChainedAuditEntry({
      digestId,
      fromState: "EVALUATING",
      toState: "SELECTED",
      decision: "SELECTED",
      actorRole,
      articleCount: normalizedArticles.length,
      reason: "FRESHNESS_SLA_VERIFIED",
      correlationId,
      recordedAt: nowIso,
    });
    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/freshness-sla-audit-trail-guard",
      type: "den.news.freshness_sla.audit_selected.v1",
      subject: digestId,
      time: nowIso,
      datacontenttype: "application/json",
      data: {
        digestId,
        selectedCount: normalizedArticles.length,
        slaWindowMinutes: this.slaWindowMinutes,
        actorRole,
        correlationId,
        auditEntryHash: entry.entryHash,
        sequence: entry.sequence,
      },
    });

    return {
      digestId,
      state: "SELECTED",
      selectedCount: normalizedArticles.length,
      selectedArticleIds,
      auditEntryHash: entry.entryHash,
      sequence: entry.sequence,
      evaluatedAt: nowIso,
    };
  }

  async filterFreshArticlesWithAudit(
    digestId: string,
    actorRole: string,
    articles: AuditedFreshnessArticleCandidate[],
    correlationId?: string,
  ): Promise<AuditedFilterFreshResult> {
    const trimmedDigestId = String(digestId || "").trim();
    if (!trimmedDigestId || !Array.isArray(articles)) {
      throw new FeedFreshnessSlaAuditError(
        "EMPTY_DIGEST",
        "Digest must include a non-empty digestId and an article list.",
      );
    }
    const normalizedActor = String(actorRole || "").trim();
    if (!normalizedActor) {
      throw new FeedFreshnessSlaAuditError("INVALID_ACTOR", "Request must include a non-empty actorRole.");
    }
    const corrId = String(correlationId || "").trim() || crypto.randomUUID();
    const now = this.currentDate();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    const fresh: AuditedFreshnessArticleCandidate[] = [];
    const suppressed: AuditedStaleSuppressionTelemetryRecord[] = [];
    for (const article of articles) {
      const check = this.evaluateArticle(article, nowMs);
      if (check.ok) {
        fresh.push(structuredClone({ ...article, articleId: article.articleId.trim() }));
      } else {
        const record = await this.recordSuppressionTelemetry({
          digestId: trimmedDigestId,
          article,
          reason: check.reason,
          ageMinutes: check.ageMinutes,
          actorRole: normalizedActor,
          correlationId: corrId,
          nowIso,
        });
        suppressed.push(record);
      }
    }

    const entry = await this.appendChainedAuditEntry({
      digestId: trimmedDigestId,
      fromState: "EVALUATING",
      toState: fresh.length > 0 ? "SELECTED" : "SUPPRESSED",
      decision: "FILTERED",
      actorRole: normalizedActor,
      articleCount: articles.length,
      reason: `FILTERED_FRESH_${fresh.length}_SUPPRESSED_${suppressed.length}`,
      correlationId: corrId,
      recordedAt: nowIso,
    });

    return {
      digestId: trimmedDigestId,
      fresh,
      suppressed,
      auditEntryHash: entry.entryHash,
      sequence: entry.sequence,
    };
  }

  async transitionDigestState(
    request: FreshnessDigestTransitionRequest,
  ): Promise<FreshnessSlaAuditEntry> {
    const actorRole = String(request.actorRole || "").trim();
    if (!actorRole) {
      throw new FeedFreshnessSlaAuditError("INVALID_ACTOR", "Transition must include a non-empty actorRole.");
    }
    const digestId = String(request.digestId || "").trim();
    if (!digestId) {
      throw new FeedFreshnessSlaAuditError("EMPTY_DIGEST", "Transition must include a non-empty digestId.");
    }
    const correlationId = String(request.correlationId || "").trim() || crypto.randomUUID();
    const justification = String(request.justification || "").trim();
    const nowIso = this.currentDate().toISOString();

    const digest = await this.store.findDigestById(digestId);
    if (!digest) {
      throw new FeedFreshnessSlaAuditError(
        "DIGEST_NOT_FOUND",
        `Digest '${digestId}' was not found in freshness audit store.`,
        digestId,
      );
    }

    const fromState = digest.state;
    const toState = request.targetState;
    const allowedFromSelected =
      fromState === "SELECTED" && (toState === "PUBLISHED" || toState === "SUPPRESSED");
    const allowedOwnerOverride =
      fromState === "SUPPRESSED" &&
      toState === "SELECTED" &&
      actorRole === "owner" &&
      justification.length > 0;

    if (!allowedFromSelected && !allowedOwnerOverride) {
      throw new FeedFreshnessSlaAuditError(
        "INVALID_STATE_TRANSITION",
        `Transition '${fromState} -> ${toState}' is not permitted for digest '${digestId}'.`,
        digestId,
      );
    }

    await this.store.saveDigest({
      ...digest,
      state: toState,
      updatedAt: nowIso,
    });

    const entry = await this.appendChainedAuditEntry({
      digestId,
      fromState,
      toState,
      decision: "TRANSITIONED",
      actorRole,
      articleCount: digest.articleIds.length,
      reason: justification || `${fromState}_TO_${toState}`,
      correlationId,
      recordedAt: nowIso,
    });

    await this.outbox.append({
      specversion: "1.0",
      id: crypto.randomUUID(),
      source: "/den/services/freshness-sla-audit-trail-guard",
      type: "den.news.freshness_sla.state_transitioned.v1",
      subject: digestId,
      time: nowIso,
      datacontenttype: "application/json",
      data: {
        digestId,
        fromState,
        toState,
        actorRole,
        correlationId,
        auditEntryHash: entry.entryHash,
        sequence: entry.sequence,
      },
    });
    return entry;
  }

  async getAuditTrailForDigest(digestId: string): Promise<FreshnessSlaAuditEntry[]> {
    const trimmed = String(digestId || "").trim();
    const all = await this.store.listAuditEntries();
    return all.filter((entry) => entry.digestId === trimmed);
  }

  async verifyAuditChain(): Promise<FreshnessAuditChainVerificationResult> {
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
      const recomputed = computeFreshnessAuditEntryHash(rest);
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

  async assertAuditChainIntegrity(): Promise<FreshnessAuditChainVerificationResult> {
    const result = await this.verifyAuditChain();
    if (!result.valid) {
      throw new FeedFreshnessSlaAuditError(
        "AUDIT_CHAIN_TAMPERED",
        result.reason || "Freshness SLA audit chain integrity check failed.",
      );
    }
    return result;
  }
}
