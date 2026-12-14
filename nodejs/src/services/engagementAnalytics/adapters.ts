import { SUPPORTED_CHANNEL_PLATFORMS, type ChannelPlatform } from "../channels/ports.js";
import type {
  EngagementAnalyticsStorePort,
  EngagementIdempotencyPort,
  EngagementMetricsFetcherPort,
  EngagementOutboxPort,
  RateLimitBucketPort,
} from "./ports.js";
import {
  ENGAGEMENT_OFFICIAL_API,
  type EngagementOutboxEvent,
  type IngestEngagementResult,
  type NormalizedEngagementMetric,
  type RateLimitDecision,
  type RawPlatformMetricSnapshot,
} from "./types.js";

/** Creates local zero-outbound dry-run metrics fetchers across all four official social APIs. */
export function createDryRunEngagementFetchers(
  overrides: Partial<Record<ChannelPlatform, EngagementMetricsFetcherPort>> = {},
): Record<ChannelPlatform, EngagementMetricsFetcherPort> {
  const buildDefault = (platform: ChannelPlatform): EngagementMetricsFetcherPort => ({
    platform,
    officialApi: ENGAGEMENT_OFFICIAL_API[platform],
    async fetchMetrics(): Promise<RawPlatformMetricSnapshot[]> {
      return [
        {
          externalPostId: `dry_${platform}_post_1`,
          contentId: "short-ev-w49",
          publishedAt: "2026-12-02T10:00:00.000Z",
          views: 1200,
          likes: 90,
          comments: 12,
          shares: 18,
          reach: 1050,
          followersAtSnapshot: 1000,
        },
        {
          externalPostId: `dry_${platform}_post_2`,
          contentId: "short-ev-w50",
          publishedAt: "2026-12-09T10:00:00.000Z",
          views: 1800,
          likes: 150,
          comments: 20,
          shares: 30,
          reach: 1600,
          followersAtSnapshot: 1120,
        },
      ];
    },
  });

  return Object.fromEntries(
    SUPPORTED_CHANNEL_PLATFORMS.map((p) => [p, overrides[p] ?? buildDefault(p)]),
  ) as Record<ChannelPlatform, EngagementMetricsFetcherPort>;
}

/** Deterministic in-memory token-bucket rate limiter matching Redis bucket semantics. */
export class InMemoryRateLimitBucket implements RateLimitBucketPort {
  private readonly buckets = new Map<string, { count: number; resetMs: number }>();

  async consumeToken(
    key: string,
    options: { capacity: number; windowSeconds: number; now: Date },
  ): Promise<RateLimitDecision> {
    const nowMs = options.now.getTime();
    const existing = this.buckets.get(key);
    if (!existing || existing.resetMs <= nowMs) {
      const resetMs = nowMs + options.windowSeconds * 1000;
      const count = 1;
      this.buckets.set(key, { count, resetMs });
      return {
        allowed: count <= options.capacity,
        remaining: Math.max(0, options.capacity - count),
        resetAt: new Date(resetMs).toISOString(),
        limit: options.capacity,
      };
    }

    const nextCount = existing.count + 1;
    existing.count = nextCount;
    return {
      allowed: nextCount <= options.capacity,
      remaining: Math.max(0, options.capacity - nextCount),
      resetAt: new Date(existing.resetMs).toISOString(),
      limit: options.capacity,
    };
  }
}

export interface MinimalRedisRateClient {
  incr(key: string): Promise<number>;
  pexpire(key: string, ttlMs: number): Promise<number>;
  pttl(key: string): Promise<number>;
}

/** Redis-backed sliding-window counter adapter enforcing per-platform API rate limits. */
export class RedisRateLimitBucket implements RateLimitBucketPort {
  constructor(private readonly client: MinimalRedisRateClient) {}

  async consumeToken(
    key: string,
    options: { capacity: number; windowSeconds: number; now: Date },
  ): Promise<RateLimitDecision> {
    const ttlMs = options.windowSeconds * 1000;
    const count = await this.client.incr(key);
    if (count === 1) {
      await this.client.pexpire(key, ttlMs);
    }
    const rawTtl = await this.client.pttl(key);
    const effectiveTtl = rawTtl > 0 ? rawTtl : ttlMs;
    return {
      allowed: count <= options.capacity,
      remaining: Math.max(0, options.capacity - count),
      resetAt: new Date(options.now.getTime() + effectiveTtl).toISOString(),
      limit: options.capacity,
    };
  }
}

/** In-memory store for normalized engagement telemetry snapshots. */
export class InMemoryEngagementStore implements EngagementAnalyticsStorePort {
  private readonly records = new Map<string, NormalizedEngagementMetric>();

  async saveSnapshots(snapshots: readonly NormalizedEngagementMetric[]): Promise<void> {
    for (const s of snapshots) {
      this.records.set(`${s.platform}:${s.externalPostId}`, s);
    }
  }

  async listSnapshots(filter: { platform?: ChannelPlatform; from?: string; to?: string } = {}): Promise<NormalizedEngagementMetric[]> {
    const fromMs = filter.from ? Date.parse(filter.from) : null;
    const toMs = filter.to ? Date.parse(filter.to) : null;
    return [...this.records.values()].filter((row) => {
      if (filter.platform && row.platform !== filter.platform) return false;
      const rowMs = Date.parse(row.publishedAt);
      const afterFrom = fromMs === null || rowMs >= fromMs;
      const beforeTo = toMs === null || rowMs <= toMs;
      return afterFrom && beforeTo;
    });
  }
}

/** Deterministic in-memory idempotency store for engagement ingestion commands. */
export class InMemoryEngagementIdempotencyStore implements EngagementIdempotencyPort {
  private readonly store = new Map<string, IngestEngagementResult>();

  async findByKey(key: string): Promise<IngestEngagementResult | null> {
    return this.store.get(key) ?? null;
  }

  async save(key: string, result: IngestEngagementResult): Promise<void> {
    this.store.set(key, result);
  }
}

/** In-memory CloudEvents outbox collector for engagement.metrics.ingested.v1 events. */
export class InMemoryEngagementOutbox implements EngagementOutboxPort {
  private readonly events: EngagementOutboxEvent[] = [];

  async enqueue(event: EngagementOutboxEvent): Promise<void> {
    this.events.push(event);
  }

  list(): EngagementOutboxEvent[] {
    return [...this.events];
  }
}
