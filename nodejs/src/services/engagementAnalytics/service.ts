import type { ChannelMode, ChannelPlatform } from "../channels/ports.js";
import {
  DEFAULT_PLATFORM_RATE_LIMITS,
  EngagementAnalyticsError,
  aggregateGrowthAndCohortKpis,
  assertValidAnalyticsPlatforms,
  buildEngagementCloudEvent,
  normalizePlatformSnapshot,
  validateIngestionWindow,
} from "./domain.js";
import type {
  EngagementAnalyticsStorePort,
  EngagementChannelModePort,
  EngagementIdempotencyPort,
  EngagementMetricsFetcherPort,
  EngagementOutboxPort,
  RateLimitBucketPort,
} from "./ports.js";
import type {
  EngagementDashboardSummary,
  IngestEngagementCommand,
  IngestEngagementResult,
  NormalizedEngagementMetric,
  RateLimitConfig,
  RateLimitDecision,
} from "./types.js";

/**
 * Coordinates per-platform engagement ingestion behind Redis-compatible rate-limit buckets,
 * idempotency deduplication, cohort/growth KPI aggregation, and CloudEvents 1.0 outbox emission.
 */
export class EngagementAnalyticsService {
  private sequence = 0;

  constructor(
    private readonly fetchers: Record<ChannelPlatform, EngagementMetricsFetcherPort>,
    private readonly deps: {
      rateLimiter: RateLimitBucketPort;
      store: EngagementAnalyticsStorePort;
      idempotency: EngagementIdempotencyPort;
      outbox: EngagementOutboxPort;
      channelModes?: EngagementChannelModePort;
      rateLimits?: Partial<Record<ChannelPlatform, RateLimitConfig>>;
      now?: () => Date;
    },
  ) {}

  async ingest(command: IngestEngagementCommand): Promise<IngestEngagementResult> {
    const idempotencyKey = typeof command.idempotencyKey === "string" ? command.idempotencyKey.trim() : "";
    if (!idempotencyKey) {
      throw new EngagementAnalyticsError(400, "invalid_engagement_input", "idempotencyKey is required");
    }

    const existing = await this.deps.idempotency.findByKey(idempotencyKey);
    if (existing) {
      return { ...existing, deduplicated: true };
    }

    const { startIso, endIso } = validateIngestionWindow(command.windowStart, command.windowEnd);
    const platforms = assertValidAnalyticsPlatforms(command.platforms);
    const now = this.deps.now ? this.deps.now() : new Date();

    const rateDecisions: Partial<Record<ChannelPlatform, RateLimitDecision>> = {};
    const effectiveModes: Partial<Record<ChannelPlatform, ChannelMode>> = {};

    for (const platform of platforms) {
      const fetcher = this.fetchers[platform];
      if (!fetcher) {
        throw new EngagementAnalyticsError(500, "missing_metrics_fetcher", `Missing metrics fetcher for '${platform}'`);
      }
      const limitCfg = this.deps.rateLimits?.[platform] ?? DEFAULT_PLATFORM_RATE_LIMITS[platform];
      const decision = await this.deps.rateLimiter.consumeToken(`den:rate:engagement:${platform}`, {
        capacity: limitCfg.capacity,
        windowSeconds: limitCfg.windowSeconds,
        now,
      });
      if (!decision.allowed) {
        throw new EngagementAnalyticsError(
          429,
          "rate_limit_exceeded",
          `Rate limit exceeded for '${platform}' (limit ${decision.limit}; resets at ${decision.resetAt})`,
        );
      }
      rateDecisions[platform] = decision;
      const channelMode = this.deps.channelModes ? await this.deps.channelModes.getChannelMode(platform) : "dry-run";
      effectiveModes[platform] = command.forceDryRun === false && channelMode === "live" ? "live" : "dry-run";
    }

    const normalized: NormalizedEngagementMetric[] = [];
    for (const platform of platforms) {
      const fetcher = this.fetchers[platform];
      const dryRunForPlatform = (effectiveModes[platform] ?? "dry-run") === "dry-run";
      const rows = await fetcher.fetchMetrics({
        windowStart: startIso,
        windowEnd: endIso,
        dryRun: dryRunForPlatform,
      });
      for (const row of rows) {
        normalized.push(normalizePlatformSnapshot(platform, row));
      }
    }

    await this.deps.store.saveSnapshots(normalized);
    const dashboard = aggregateGrowthAndCohortKpis(normalized, startIso, endIso);
    const dryRun = platforms.every((p) => (effectiveModes[p] ?? "dry-run") === "dry-run");

    this.sequence += 1;
    const outboxEvent = buildEngagementCloudEvent({
      idempotencyKey,
      windowStart: startIso,
      windowEnd: endIso,
      dryRun,
      ingestedCount: normalized.length,
      platforms,
      dashboard,
      offset: this.sequence,
      now,
    });
    await this.deps.outbox.enqueue(outboxEvent);

    const receipt: IngestEngagementResult = {
      ingestedCount: normalized.length,
      dryRun,
      deduplicated: false,
      channelModes: effectiveModes as Record<ChannelPlatform, ChannelMode>,
      rateLimits: rateDecisions,
      dashboard,
      outboxEvent,
    };
    await this.deps.idempotency.save(idempotencyKey, receipt);
    return receipt;
  }

  async getDashboardSummary(filter: {
    platform?: ChannelPlatform;
    from?: string;
    to?: string;
  } = {}): Promise<EngagementDashboardSummary> {
    const rows = await this.deps.store.listSnapshots(filter);
    const sortedDates = rows.map((r) => r.publishedAt).sort((a, b) => a.localeCompare(b));
    const nowIso = (this.deps.now ? this.deps.now() : new Date()).toISOString();
    const start = filter.from ?? sortedDates[0] ?? nowIso;
    const end = filter.to ?? sortedDates[sortedDates.length - 1] ?? nowIso;
    return aggregateGrowthAndCohortKpis(rows, start, end);
  }
}
