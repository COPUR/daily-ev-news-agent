import type { IngestionRunResult } from "./ingestion/types.js";

export const INGESTION_ZERO_STREAK_REASONS = [
  "BLOCKED_HTTP",
  "PARSE_EMPTY",
  "RATE_LIMITED",
  "TIMEOUT",
  "DISABLED",
  "UNKNOWN",
] as const;

export type IngestionZeroStreakReason = (typeof INGESTION_ZERO_STREAK_REASONS)[number];

export const DEFAULT_MAX_STREAK_SOURCES = 500;
export const DEFAULT_MAX_STREAK_HISTORY_PER_SOURCE = 50;
export const DEFAULT_MAX_STREAK_COUNTER = 1_000_000;
export const DEFAULT_TOP_CAUSES_LIMIT = 6;
export const DEFAULT_TOP_STREAKING_SOURCES_LIMIT = 10;

const POLLED_SKIP_REASONS = new Set(["not_due", "backoff"]);

const CLOSED_REASON_SET = new Set<string>(INGESTION_ZERO_STREAK_REASONS);

const DISABLED_PATTERN =
  /\b(?:disabled|unconfigured|robots?(?:_audit)?(?::[a-z0-9_-]+)*[_\s:-]*(?:denied|disallowed)|access_disabled|source_access_disabled|source_disabled|source_paused|connector\s+disabled|not\s+configured)\b/i;
const RATE_LIMIT_PATTERN =
  /\b(?:rate[_\s-]?limit(?:ed)?|too\s+many\s+requests|429|retry[_\s-]?after|throttl(?:e|ed|ing)|quota[_\s-]?exceeded)\b/i;
const TIMEOUT_PATTERN =
  /\b(?:time[_\s-]?out|timed[_\s-]?out|etimedout|esockettimedout|econnaborted|deadline[_\s-]?exceeded|gateway[_\s-]?timeout|request[_\s-]?timeout|408|504)\b/i;
const BLOCKED_HTTP_PATTERN =
  /\b(?:source_blocked|access_blocked|article_blocked|blocked_http|bot[_\s-]?challenge|cloudflare|captcha|waf|forbidden|unauthorized|blocked|http[_\s:/-]*(?:401|403|406|451)|status[_\s:=]*(?:401|403|406|451))\b/i;
const PARSE_EMPTY_PATTERN =
  /\b(?:parse[_\s-]?empty|empty[_\s-]?result|empty|no[_\s-]?(?:items|records|articles|entries|results)|zero[_\s-]?(?:items|accepted|records)|malformed|invalid[_\s-]?(?:xml|json|html|feed)|parse[_\s-]?(?:fail(?:ed)?|error)|selector[_\s-]?(?:miss|empty)|out_of_range|below_min_signal_score|missing_published_at)\b/i;

export interface IngestionStreakAnalyticsOptions {
  /** Maximum distinct sources held in bounded memory (clamped 1..10,000). */
  maxSources?: number;
  /** Maximum recent zero-ingestion reason observations kept per source (clamped 1..1,000). */
  maxHistoryPerSource?: number;
  /** Saturation ceiling for counters (clamped 1..Number.MAX_SAFE_INTEGER). */
  maxCounter?: number;
  /** When true (default), polling skips ("not_due", "backoff") do not advance streaks. */
  ignorePolledSkips?: boolean;
  /** Maximum top causes returned in summaries (clamped 1..6). */
  topCausesLimit?: number;
  /** Maximum top streaking sources returned in fleet summaries (clamped 1..100). */
  topSourcesLimit?: number;
  /** Optional clock used when observation omits observedAt. */
  now?: () => Date;
}

export interface IngestionStreakObservationInput {
  sourceId: string;
  sourceName?: string | null;
  acceptedItems?: number | null;
  fetchedItems?: number | null;
  reason?: string | null;
  skipReason?: string | null;
  disabled?: boolean;
  statusCode?: number | null;
  errors?: readonly string[] | string | null;
  warnings?: readonly string[] | string | null;
  outcome?: string | null;
  skipped?: boolean;
  observedAt?: Date | string | null;
}

export interface IngestionTopCause {
  reason: IngestionZeroStreakReason;
  count: number;
  share: number;
}

export interface IngestionFleetTopCause extends IngestionTopCause {
  affectedSourceCount: number;
  activeAffectedSourceCount: number;
}

export interface SourceZeroIngestionStreakSnapshot {
  sourceId: string;
  sourceName: string;
  activeStreak: number;
  maxStreak: number;
  isZeroStreakActive: boolean;
  lastZeroReason: IngestionZeroStreakReason | null;
  lastReason: IngestionZeroStreakReason | null;
  lastEvaluatedAt: string | null;
  lastAcceptedAt: string | null;
  lastZeroAt: string | null;
  totalEvaluatedRuns: number;
  totalZeroIngestionRuns: number;
  totalAcceptedRuns: number;
  totalAcceptedItems: number;
  reasonCounts: Record<IngestionZeroStreakReason, number>;
  activeStreakReasonCounts: Record<IngestionZeroStreakReason, number>;
  recentReasonCounts: Record<IngestionZeroStreakReason, number>;
  recentWindowSize: number;
  recentSampleCount: number;
  topCauses: IngestionTopCause[];
}

export interface IngestionStreakingSourceSummary {
  sourceId: string;
  sourceName: string;
  activeStreak: number;
  maxStreak: number;
  lastZeroReason: IngestionZeroStreakReason | null;
  topCause: IngestionZeroStreakReason | null;
}

export interface IngestionStreakFleetSummary {
  trackedSourceCount: number;
  maxSources: number;
  evictedSourceCount: number;
  activeZeroStreakSourceCount: number;
  totalZeroIngestionEvents: number;
  reasonCounts: Record<IngestionZeroStreakReason, number>;
  activeStreakReasonCounts: Record<IngestionZeroStreakReason, number>;
  topCauses: IngestionFleetTopCause[];
  activeTopCauses: IngestionFleetTopCause[];
  topStreakingSources: IngestionStreakingSourceSummary[];
  bounds: {
    maxSources: number;
    maxHistoryPerSource: number;
    maxCounter: number;
  };
}

interface NormalizedOptions {
  maxSources: number;
  maxHistoryPerSource: number;
  maxCounter: number;
  ignorePolledSkips: boolean;
  topCausesLimit: number;
  topSourcesLimit: number;
  now?: () => Date;
}

interface MutableSourceState {
  sourceId: string;
  sourceName: string;
  sequence: number;
  activeStreak: number;
  maxStreak: number;
  lastZeroReason: IngestionZeroStreakReason | null;
  lastReason: IngestionZeroStreakReason | null;
  lastEvaluatedAt: string | null;
  lastAcceptedAt: string | null;
  lastZeroAt: string | null;
  totalEvaluatedRuns: number;
  totalZeroIngestionRuns: number;
  totalAcceptedRuns: number;
  totalAcceptedItems: number;
  reasonCounts: Record<IngestionZeroStreakReason, number>;
  activeStreakReasonCounts: Record<IngestionZeroStreakReason, number>;
  recentReasons: IngestionZeroStreakReason[];
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function normalizeText(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function toStringList(value: readonly string[] | string | null | undefined): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeText(item)).filter(Boolean);
  }
  const single = normalizeText(value);
  return single ? [single] : [];
}

function toIsoTimestamp(value: Date | string | null | undefined, now?: () => Date): string | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = new Date(trimmed);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
  }
  if (now) {
    const generated = now();
    return Number.isFinite(generated.getTime()) ? generated.toISOString() : null;
  }
  return null;
}

function saturateAdd(current: number, delta: number, maxCounter: number): number {
  const safeDelta = Number.isFinite(delta) && delta > 0 ? Math.floor(delta) : 0;
  return Math.min(maxCounter, current + safeDelta);
}

/** Creates a zero-initialized closed-bucket counter map. */
export function createEmptyReasonCounts(): Record<IngestionZeroStreakReason, number> {
  return {
    BLOCKED_HTTP: 0,
    PARSE_EMPTY: 0,
    RATE_LIMITED: 0,
    TIMEOUT: 0,
    DISABLED: 0,
    UNKNOWN: 0,
  };
}

function normalizeOptions(options: IngestionStreakAnalyticsOptions = {}): NormalizedOptions {
  return {
    maxSources: clampInt(options.maxSources, DEFAULT_MAX_STREAK_SOURCES, 1, 10_000),
    maxHistoryPerSource: clampInt(options.maxHistoryPerSource, DEFAULT_MAX_STREAK_HISTORY_PER_SOURCE, 1, 1_000),
    maxCounter: clampInt(options.maxCounter, DEFAULT_MAX_STREAK_COUNTER, 1, Number.MAX_SAFE_INTEGER),
    ignorePolledSkips: options.ignorePolledSkips !== false,
    topCausesLimit: clampInt(options.topCausesLimit, DEFAULT_TOP_CAUSES_LIMIT, 1, INGESTION_ZERO_STREAK_REASONS.length),
    topSourcesLimit: clampInt(options.topSourcesLimit, DEFAULT_TOP_STREAKING_SOURCES_LIMIT, 1, 100),
    now: options.now,
  };
}

function isPolledSkip(input: IngestionStreakObservationInput): boolean {
  const skipReason = normalizeText(input.skipReason).toLowerCase();
  if (!skipReason) return false;
  if (input.skipped === false) return false;
  return POLLED_SKIP_REASONS.has(skipReason);
}

/**
 * Classifies a zero-ingestion observation into one of the closed reason buckets.
 * Explicit bucket names and HTTP status codes take precedence over text matching.
 */
export function classifyZeroIngestionReason(
  input: Omit<IngestionStreakObservationInput, "sourceId">,
): IngestionZeroStreakReason {
  if (input.disabled === true) {
    return "DISABLED";
  }

  const explicitReason = normalizeText(input.reason).toUpperCase();
  if (CLOSED_REASON_SET.has(explicitReason)) {
    return explicitReason as IngestionZeroStreakReason;
  }

  const statusCode = Number(input.statusCode);
  if (Number.isInteger(statusCode)) {
    if (statusCode === 429) return "RATE_LIMITED";
    if (statusCode === 408 || statusCode === 504) return "TIMEOUT";
    if (statusCode === 401 || statusCode === 403 || statusCode === 406 || statusCode === 451) {
      return "BLOCKED_HTTP";
    }
  }

  const errors = toStringList(input.errors);
  const warnings = toStringList(input.warnings);
  const signalText = [
    normalizeText(input.skipReason),
    normalizeText(input.reason),
    ...errors,
    ...warnings,
  ]
    .filter(Boolean)
    .join(" | ");

  if (signalText) {
    if (DISABLED_PATTERN.test(signalText)) return "DISABLED";
    if (RATE_LIMIT_PATTERN.test(signalText)) return "RATE_LIMITED";
    if (TIMEOUT_PATTERN.test(signalText)) return "TIMEOUT";
    if (BLOCKED_HTTP_PATTERN.test(signalText)) return "BLOCKED_HTTP";
    if (PARSE_EMPTY_PATTERN.test(signalText)) return "PARSE_EMPTY";
  }

  const hasErrors = errors.length > 0 || normalizeText(input.outcome).toLowerCase() === "failed";
  const hasUnclassifiedExplicitReason = normalizeText(input.reason).length > 0;
  if (!hasErrors && !hasUnclassifiedExplicitReason && input.fetchedItems !== undefined && input.fetchedItems !== null) {
    const fetched = Number(input.fetchedItems);
    if (Number.isFinite(fetched) && fetched >= 0) {
      return "PARSE_EMPTY";
    }
  }

  return "UNKNOWN";
}

/**
 * Produces deterministic, descending-sorted top causes from closed reason counts.
 */
export function buildTopIngestionCauses(
  reasonCounts: Readonly<Record<IngestionZeroStreakReason, number>>,
  limit = DEFAULT_TOP_CAUSES_LIMIT,
): IngestionTopCause[] {
  const safeLimit = clampInt(limit, DEFAULT_TOP_CAUSES_LIMIT, 1, INGESTION_ZERO_STREAK_REASONS.length);
  const total = INGESTION_ZERO_STREAK_REASONS.reduce(
    (sum, reason) => sum + Math.max(0, Number(reasonCounts[reason] ?? 0)),
    0,
  );
  if (total <= 0) return [];

  return INGESTION_ZERO_STREAK_REASONS
    .map((reason, orderIndex) => ({
      reason,
      count: Math.max(0, Math.floor(Number(reasonCounts[reason] ?? 0))),
      orderIndex,
    }))
    .filter((entry) => entry.count > 0)
    .sort((left, right) => right.count - left.count || left.orderIndex - right.orderIndex)
    .slice(0, safeLimit)
    .map(({ reason, count }) => ({
      reason,
      count,
      share: Number((count / total).toFixed(4)),
    }));
}

function countRecentReasons(recentReasons: readonly IngestionZeroStreakReason[]): Record<IngestionZeroStreakReason, number> {
  const counts = createEmptyReasonCounts();
  for (const reason of recentReasons) {
    counts[reason] += 1;
  }
  return counts;
}

function toSnapshot(
  state: MutableSourceState,
  options: NormalizedOptions,
): SourceZeroIngestionStreakSnapshot {
  const topCauses = buildTopIngestionCauses(state.reasonCounts, options.topCausesLimit);
  return {
    sourceId: state.sourceId,
    sourceName: state.sourceName,
    activeStreak: state.activeStreak,
    maxStreak: state.maxStreak,
    isZeroStreakActive: state.activeStreak > 0,
    lastZeroReason: state.lastZeroReason,
    lastReason: state.lastReason,
    lastEvaluatedAt: state.lastEvaluatedAt,
    lastAcceptedAt: state.lastAcceptedAt,
    lastZeroAt: state.lastZeroAt,
    totalEvaluatedRuns: state.totalEvaluatedRuns,
    totalZeroIngestionRuns: state.totalZeroIngestionRuns,
    totalAcceptedRuns: state.totalAcceptedRuns,
    totalAcceptedItems: state.totalAcceptedItems,
    reasonCounts: { ...state.reasonCounts },
    activeStreakReasonCounts: { ...state.activeStreakReasonCounts },
    recentReasonCounts: countRecentReasons(state.recentReasons),
    recentWindowSize: options.maxHistoryPerSource,
    recentSampleCount: state.recentReasons.length,
    topCauses,
  };
}

/**
 * Bounded per-source zero-ingestion streak tracker for operator health and API surfaces.
 */
export class IngestionStreakTracker {
  private readonly options: NormalizedOptions;
  private readonly sources = new Map<string, MutableSourceState>();
  private sequence = 0;
  private evictedSourceCount = 0;

  constructor(options: IngestionStreakAnalyticsOptions = {}) {
    this.options = normalizeOptions(options);
  }

  private evictIfAtCapacity(incomingSourceId: string): void {
    if (this.sources.has(incomingSourceId) || this.sources.size < this.options.maxSources) {
      return;
    }

    let victimKey: string | null = null;
    let victimInactive = false;
    let victimSequence = Number.POSITIVE_INFINITY;

    for (const [key, state] of this.sources.entries()) {
      const isInactive = state.activeStreak === 0;
      const shouldPreferVictim =
        victimKey === null
        || (isInactive && !victimInactive)
        || (isInactive === victimInactive && state.sequence < victimSequence);
      if (shouldPreferVictim) {
        victimKey = key;
        victimInactive = isInactive;
        victimSequence = state.sequence;
      }
    }

    if (victimKey !== null) {
      this.sources.delete(victimKey);
      this.evictedSourceCount = saturateAdd(this.evictedSourceCount, 1, this.options.maxCounter);
    }
  }

  private getOrCreateState(sourceId: string, explicitSourceName: string): MutableSourceState {
    const existing = this.sources.get(sourceId);
    if (existing) {
      if (explicitSourceName) existing.sourceName = explicitSourceName;
      return existing;
    }
    this.evictIfAtCapacity(sourceId);
    const created: MutableSourceState = {
      sourceId,
      sourceName: explicitSourceName || sourceId,
      sequence: 0,
      activeStreak: 0,
      maxStreak: 0,
      lastZeroReason: null,
      lastReason: null,
      lastEvaluatedAt: null,
      lastAcceptedAt: null,
      lastZeroAt: null,
      totalEvaluatedRuns: 0,
      totalZeroIngestionRuns: 0,
      totalAcceptedRuns: 0,
      totalAcceptedItems: 0,
      reasonCounts: createEmptyReasonCounts(),
      activeStreakReasonCounts: createEmptyReasonCounts(),
      recentReasons: [],
    };
    this.sources.set(sourceId, created);
    return created;
  }

  /**
   * Records a single source ingestion outcome and returns its updated bounded snapshot,
   * or null when the observation was an ignored polling/backoff skip.
   */
  record(input: IngestionStreakObservationInput): SourceZeroIngestionStreakSnapshot | null {
    const sourceId = normalizeText(input.sourceId);
    if (!sourceId) {
      throw new Error("sourceId is required to record ingestion streak analytics.");
    }
    if (this.options.ignorePolledSkips && isPolledSkip(input)) {
      return null;
    }

    const explicitSourceName = normalizeText(input.sourceName);
    const state = this.getOrCreateState(sourceId, explicitSourceName);
    this.sequence += 1;
    state.sequence = this.sequence;

    const observedAt = toIsoTimestamp(input.observedAt, this.options.now);
    if (observedAt) {
      state.lastEvaluatedAt = observedAt;
    }
    state.totalEvaluatedRuns = saturateAdd(state.totalEvaluatedRuns, 1, this.options.maxCounter);

    const parsedAccepted = Number(input.acceptedItems ?? 0);
    const acceptedItems = Number.isFinite(parsedAccepted) && parsedAccepted > 0 ? Math.floor(parsedAccepted) : 0;

    if (acceptedItems > 0) {
      state.activeStreak = 0;
      state.lastZeroReason = null;
      state.activeStreakReasonCounts = createEmptyReasonCounts();
      state.totalAcceptedRuns = saturateAdd(state.totalAcceptedRuns, 1, this.options.maxCounter);
      state.totalAcceptedItems = saturateAdd(state.totalAcceptedItems, acceptedItems, this.options.maxCounter);
      if (observedAt) {
        state.lastAcceptedAt = observedAt;
      }
      return toSnapshot(state, this.options);
    }

    const reason = classifyZeroIngestionReason(input);
    state.activeStreak = saturateAdd(state.activeStreak, 1, this.options.maxCounter);
    state.maxStreak = Math.max(state.maxStreak, state.activeStreak);
    state.lastZeroReason = reason;
    state.lastReason = reason;
    state.totalZeroIngestionRuns = saturateAdd(state.totalZeroIngestionRuns, 1, this.options.maxCounter);
    state.reasonCounts[reason] = saturateAdd(state.reasonCounts[reason], 1, this.options.maxCounter);
    state.activeStreakReasonCounts[reason] = saturateAdd(
      state.activeStreakReasonCounts[reason],
      1,
      this.options.maxCounter,
    );
    if (state.recentReasons.length >= this.options.maxHistoryPerSource) {
      state.recentReasons.shift();
    }
    state.recentReasons.push(reason);
    if (observedAt) {
      state.lastZeroAt = observedAt;
    }

    return toSnapshot(state, this.options);
  }

  recordBatch(inputs: readonly IngestionStreakObservationInput[]): SourceZeroIngestionStreakSnapshot[] {
    const snapshots = new Map<string, SourceZeroIngestionStreakSnapshot>();
    for (const input of inputs) {
      const updated = this.record(input);
      if (updated) {
        snapshots.set(updated.sourceId, updated);
      }
    }
    return [...snapshots.values()];
  }

  resetSource(sourceIdRaw: string, observedAt?: Date | string | null): SourceZeroIngestionStreakSnapshot | null {
    const sourceId = normalizeText(sourceIdRaw);
    const state = this.sources.get(sourceId);
    if (!state) return null;

    state.activeStreak = 0;
    state.lastZeroReason = null;
    state.activeStreakReasonCounts = createEmptyReasonCounts();
    const iso = toIsoTimestamp(observedAt, this.options.now);
    if (iso) {
      state.lastAcceptedAt = iso;
      state.lastEvaluatedAt = iso;
    }
    return toSnapshot(state, this.options);
  }

  getSource(sourceIdRaw: string): SourceZeroIngestionStreakSnapshot | null {
    const state = this.sources.get(normalizeText(sourceIdRaw));
    return state ? toSnapshot(state, this.options) : null;
  }

  listSources(): SourceZeroIngestionStreakSnapshot[] {
    return [...this.sources.values()]
      .sort((left, right) => {
        if (right.activeStreak !== left.activeStreak) return right.activeStreak - left.activeStreak;
        if (right.maxStreak !== left.maxStreak) return right.maxStreak - left.maxStreak;
        return left.sourceId.localeCompare(right.sourceId);
      })
      .map((state) => toSnapshot(state, this.options));
  }

  getSummary(): IngestionStreakFleetSummary {
    const reasonCounts = createEmptyReasonCounts();
    const activeStreakReasonCounts = createEmptyReasonCounts();
    const affectedCounts = createEmptyReasonCounts();
    const activeAffectedCounts = createEmptyReasonCounts();

    let activeZeroStreakSourceCount = 0;
    let totalZeroIngestionEvents = 0;

    for (const state of this.sources.values()) {
      if (state.activeStreak > 0) {
        activeZeroStreakSourceCount += 1;
      }
      totalZeroIngestionEvents = saturateAdd(
        totalZeroIngestionEvents,
        state.totalZeroIngestionRuns,
        this.options.maxCounter,
      );
      for (const reason of INGESTION_ZERO_STREAK_REASONS) {
        const count = state.reasonCounts[reason];
        const activeCount = state.activeStreakReasonCounts[reason];
        reasonCounts[reason] = saturateAdd(reasonCounts[reason], count, this.options.maxCounter);
        activeStreakReasonCounts[reason] = saturateAdd(
          activeStreakReasonCounts[reason],
          activeCount,
          this.options.maxCounter,
        );
        if (count > 0) affectedCounts[reason] += 1;
        if (activeCount > 0) activeAffectedCounts[reason] += 1;
      }
    }

    const toFleetCauses = (counts: Record<IngestionZeroStreakReason, number>): IngestionFleetTopCause[] =>
      buildTopIngestionCauses(counts, this.options.topCausesLimit).map((cause) => ({
        ...cause,
        affectedSourceCount: affectedCounts[cause.reason],
        activeAffectedSourceCount: activeAffectedCounts[cause.reason],
      }));

    const topStreakingSources = [...this.sources.values()]
      .filter((state) => state.activeStreak > 0)
      .sort((left, right) => {
        if (right.activeStreak !== left.activeStreak) return right.activeStreak - left.activeStreak;
        if (right.maxStreak !== left.maxStreak) return right.maxStreak - left.maxStreak;
        return left.sourceId.localeCompare(right.sourceId);
      })
      .slice(0, this.options.topSourcesLimit)
      .map((state) => {
        const activeTop = buildTopIngestionCauses(state.activeStreakReasonCounts, 1)[0] ?? null;
        return {
          sourceId: state.sourceId,
          sourceName: state.sourceName,
          activeStreak: state.activeStreak,
          maxStreak: state.maxStreak,
          lastZeroReason: state.lastZeroReason,
          topCause: activeTop?.reason ?? state.lastZeroReason,
        };
      });

    return {
      trackedSourceCount: this.sources.size,
      maxSources: this.options.maxSources,
      evictedSourceCount: this.evictedSourceCount,
      activeZeroStreakSourceCount,
      totalZeroIngestionEvents,
      reasonCounts,
      activeStreakReasonCounts,
      topCauses: toFleetCauses(reasonCounts),
      activeTopCauses: toFleetCauses(activeStreakReasonCounts),
      topStreakingSources,
      bounds: {
        maxSources: this.options.maxSources,
        maxHistoryPerSource: this.options.maxHistoryPerSource,
        maxCounter: this.options.maxCounter,
      },
    };
  }
}

/**
 * Converts a single source summary entry emitted by `runIngestionApplication()`
 * into an observation input for `IngestionStreakTracker`.
 */
export function toStreakObservationFromRunSource(
  sourceSummary: Record<string, unknown>,
  observedAt?: Date | string | null,
): IngestionStreakObservationInput {
  const skipDetails = sourceSummary.skipDetails && typeof sourceSummary.skipDetails === "object"
    ? (sourceSummary.skipDetails as Record<string, unknown>)
    : {};
  const accessDecision = sourceSummary.accessDecision && typeof sourceSummary.accessDecision === "object"
    ? (sourceSummary.accessDecision as Record<string, unknown>)
    : {};
  const warnings = Array.isArray(sourceSummary.warnings)
    ? sourceSummary.warnings.map((item) => String(item ?? ""))
    : [];
  if (typeof skipDetails.warning === "string" && skipDetails.warning.trim()) {
    warnings.push(skipDetails.warning);
  }
  const errors = Array.isArray(sourceSummary.errors)
    ? sourceSummary.errors.map((item) => String(item ?? ""))
    : [];
  const skipReason = typeof sourceSummary.skipReason === "string" ? sourceSummary.skipReason : null;
  const disabledReason = typeof sourceSummary.sourceDisabledReason === "string"
    ? sourceSummary.sourceDisabledReason
    : null;
  const disabled =
    accessDecision.state === "disabled"
    || skipReason === "source_access_disabled"
    || skipReason === "source_disabled"
    || skipReason === "unconfigured"
    || Boolean(sourceSummary.sourceDisabled);

  return {
    sourceId: String(sourceSummary.sourceId ?? ""),
    sourceName: typeof sourceSummary.sourceName === "string" ? sourceSummary.sourceName : null,
    acceptedItems: Number(sourceSummary.ingested ?? 0),
    fetchedItems: sourceSummary.fetched !== undefined ? Number(sourceSummary.fetched) : null,
    skipReason,
    reason: typeof accessDecision.reasonCode === "string" ? accessDecision.reasonCode : disabledReason,
    disabled,
    errors,
    warnings,
    outcome: typeof sourceSummary.outcome === "string" ? sourceSummary.outcome : null,
    skipped: Boolean(sourceSummary.skipped),
    observedAt,
  };
}

/**
 * Records all source summaries from an `IngestionRunResult` into a tracker.
 */
export function recordIngestionRunStreaks(
  tracker: IngestionStreakTracker,
  runResult: Pick<IngestionRunResult, "sources">,
  observedAt?: Date | string | null,
): SourceZeroIngestionStreakSnapshot[] {
  const inputs = (runResult.sources ?? [])
    .filter((entry) => entry && typeof entry === "object" && String((entry as Record<string, unknown>).sourceId ?? "").trim())
    .map((entry) => toStreakObservationFromRunSource(entry as Record<string, unknown>, observedAt));
  return tracker.recordBatch(inputs);
}

/**
 * Pure batch helper returning bounded per-source streak snapshots and fleet top causes.
 */
export function analyzeIngestionStreaks(
  events: readonly IngestionStreakObservationInput[],
  options: IngestionStreakAnalyticsOptions = {},
): {
  sources: SourceZeroIngestionStreakSnapshot[];
  summary: IngestionStreakFleetSummary;
} {
  const tracker = new IngestionStreakTracker(options);
  tracker.recordBatch(events);
  return {
    sources: tracker.listSources(),
    summary: tracker.getSummary(),
  };
}
