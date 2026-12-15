import { describe, expect, it } from "vitest";
import { ChannelModeService } from "../src/services/channels/service.js";
import type { ChannelConfigRecord, ChannelModeRepositoryPort, ChannelPlatform } from "../src/services/channels/ports.js";
import {
  ENGAGEMENT_ANALYTICS_ASYNCAPI_CONTRACT,
  ENGAGEMENT_ANALYTICS_OPENAPI_CONTRACT,
  EngagementAnalyticsService,
  InMemoryEngagementIdempotencyStore,
  InMemoryEngagementOutbox,
  InMemoryEngagementStore,
  InMemoryRateLimitBucket,
  RedisRateLimitBucket,
  aggregateGrowthAndCohortKpis,
  createDryRunEngagementFetchers,
} from "../src/services/engagementAnalytics/index.js";

function dryRunChannelService(): ChannelModeService {
  const repo: ChannelModeRepositoryPort = {
    async listConfigs(): Promise<ChannelConfigRecord[]> {
      return [];
    },
    async getConfig(_platform: ChannelPlatform): Promise<ChannelConfigRecord | null> {
      return null;
    },
    async switchModeWithAudit() {
      throw new Error("unused");
    },
  };
  return new ChannelModeService(repo, { liveEnabled: () => false });
}

describe("DEN-60 engagement and growth analytics (NEWS-18 & NEWS-19)", () => {
  it("defines OpenAPI 3.1 and AsyncAPI 3.0 contracts for engagement ingestion and CloudEvents outbox", () => {
    expect(ENGAGEMENT_ANALYTICS_OPENAPI_CONTRACT.openapi).toBe("3.1.0");
    expect(ENGAGEMENT_ANALYTICS_OPENAPI_CONTRACT.paths["/engagement/ingest"]).toBeDefined();
    expect(ENGAGEMENT_ANALYTICS_OPENAPI_CONTRACT.paths["/engagement/dashboard"]).toBeDefined();
    expect(ENGAGEMENT_ANALYTICS_ASYNCAPI_CONTRACT.asyncapi).toBe("3.0.0");
    expect(ENGAGEMENT_ANALYTICS_ASYNCAPI_CONTRACT.channels["engagement.metrics.ingested.v1"]).toBeDefined();
  });

  it("ingests per-platform metrics across x, youtube, tiktok, and instagram in dry-run with CloudEvents outbox & idempotency", async () => {
    let fetchCalls = 0;
    const baseFetchers = createDryRunEngagementFetchers();
    const countedFetchers = Object.fromEntries(
      (["x", "youtube", "tiktok", "instagram"] as const).map((p) => [
        p,
        {
          ...baseFetchers[p],
          async fetchMetrics(arg: Parameters<(typeof baseFetchers)[typeof p]["fetchMetrics"]>[0]) {
            fetchCalls += 1;
            return baseFetchers[p].fetchMetrics(arg);
          },
        },
      ]),
    ) as typeof baseFetchers;

    const store = new InMemoryEngagementStore();
    const outbox = new InMemoryEngagementOutbox();
    const idempotency = new InMemoryEngagementIdempotencyStore();
    const rateLimiter = new InMemoryRateLimitBucket();
    const service = new EngagementAnalyticsService(countedFetchers, {
      rateLimiter,
      store,
      idempotency,
      outbox,
      channelModes: dryRunChannelService(),
      now: () => new Date("2026-12-13T02:15:00.000Z"),
    });

    const command = {
      idempotencyKey: "eng-001",
      windowStart: "2026-12-01T00:00:00.000Z",
      windowEnd: "2026-12-13T00:00:00.000Z",
    };

    const first = await service.ingest(command);
    expect(first.dryRun).toBe(true);
    expect(first.deduplicated).toBe(false);
    expect(first.ingestedCount).toBe(8);
    expect(fetchCalls).toBe(4);
    expect(first.dashboard.platforms.map((p: { platform: string }) => p.platform)).toEqual([
      "x",
      "youtube",
      "tiktok",
      "instagram",
    ]);
    expect(first.dashboard.cohorts.length).toBeGreaterThanOrEqual(2);
    expect(outbox.list()).toHaveLength(1);
    expect(outbox.list()[0].headers).toMatchObject({
      ce_specversion: "1.0",
      ce_type: "engagement.metrics.ingested.v1",
      ce_source: "daily-ev-news-agent/engagement-analytics",
    });

    // Repeated command returns deduplicated receipt without touching fetchers or emitting duplicate outbox events
    const second = await service.ingest(command);
    expect(second.deduplicated).toBe(true);
    expect(fetchCalls).toBe(4);
    expect(outbox.list()).toHaveLength(1);
  });

  it("enforces per-platform Redis-style rate limit buckets before calling platform APIs", async () => {
    let fetcherCalled = false;
    const base = createDryRunEngagementFetchers();
    const fetchers = {
      ...base,
      x: {
        ...base.x,
        async fetchMetrics(arg: Parameters<typeof base.x.fetchMetrics>[0]) {
          fetcherCalled = true;
          return base.x.fetchMetrics(arg);
        },
      },
    };

    // Redis-backed token counter simulation returning over-limit count on 2nd call
    let counter = 0;
    const redisBucket = new RedisRateLimitBucket({
      async incr() {
        counter += 1;
        return counter;
      },
      async pexpire() {
        return 1;
      },
      async pttl() {
        return 45_000;
      },
    });

    const service = new EngagementAnalyticsService(fetchers, {
      rateLimiter: redisBucket,
      store: new InMemoryEngagementStore(),
      idempotency: new InMemoryEngagementIdempotencyStore(),
      outbox: new InMemoryEngagementOutbox(),
      rateLimits: {
        x: { capacity: 1, windowSeconds: 900 },
      },
      now: () => new Date("2026-12-13T02:20:00.000Z"),
    });

    await service.ingest({
      idempotencyKey: "eng-rl-1",
      platforms: ["x"],
      windowStart: "2026-12-01T00:00:00.000Z",
      windowEnd: "2026-12-13T00:00:00.000Z",
    });
    expect(fetcherCalled).toBe(true);

    fetcherCalled = false;
    await expect(
      service.ingest({
        idempotencyKey: "eng-rl-2",
        platforms: ["x"],
        windowStart: "2026-12-01T00:00:00.000Z",
        windowEnd: "2026-12-13T00:00:00.000Z",
      }),
    ).rejects.toThrow(/rate limit/i);
    expect(fetcherCalled).toBe(false);
  });

  it("computes cohort & growth KPIs (engagementRate, followerDelta, growthRatePct) and rejects negative/secret snapshots", async () => {
    const dashboard = aggregateGrowthAndCohortKpis(
      [
        {
          platform: "youtube",
          officialApi: "YouTube Data API v3",
          externalPostId: "yt-1",
          contentId: "short-w49",
          publishedAt: "2026-12-02T10:00:00.000Z",
          cohortKey: "2026-W49",
          impressionsOrViews: 1000,
          likes: 80,
          comments: 10,
          shares: 10,
          reach: 900,
          engagementRate: 0.1,
          followersAtSnapshot: 500,
        },
        {
          platform: "youtube",
          officialApi: "YouTube Data API v3",
          externalPostId: "yt-2",
          contentId: "short-w50",
          publishedAt: "2026-12-09T10:00:00.000Z",
          cohortKey: "2026-W50",
          impressionsOrViews: 2000,
          likes: 180,
          comments: 20,
          shares: 20,
          reach: 1800,
          engagementRate: 0.11,
          followersAtSnapshot: 650,
        },
      ],
      "2026-12-01T00:00:00.000Z",
      "2026-12-13T00:00:00.000Z",
    );

    const yt = dashboard.platforms.find((p: { platform: string }) => p.platform === "youtube");
    expect(yt).toMatchObject({
      platform: "youtube",
      postsCount: 2,
      totalViews: 3000,
      followerDelta: 150,
      growthRatePct: 30,
    });
    expect(dashboard.cohorts.map((c: { cohortKey: string }) => c.cohortKey)).toEqual(["2026-W49", "2026-W50"]);
    expect(dashboard.topContentIds[0]).toBe("short-w50");

    // Rejects negative metric values from corrupted upstream snapshot
    const badFetchers = createDryRunEngagementFetchers();
    const corruptService = new EngagementAnalyticsService(
      {
        ...badFetchers,
        tiktok: {
          ...badFetchers.tiktok,
          async fetchMetrics() {
            return [
              {
                externalPostId: "tt-bad",
                contentId: "short-bad",
                publishedAt: "2026-12-10T10:00:00.000Z",
                views: -5,
                likes: 1,
                comments: 0,
                shares: 0,
                reach: 10,
              },
            ];
          },
        },
      },
      {
        rateLimiter: new InMemoryRateLimitBucket(),
        store: new InMemoryEngagementStore(),
        idempotency: new InMemoryEngagementIdempotencyStore(),
        outbox: new InMemoryEngagementOutbox(),
      },
    );

    await expect(
      corruptService.ingest({
        idempotencyKey: "eng-bad-1",
        platforms: ["tiktok"],
        windowStart: "2026-12-01T00:00:00.000Z",
        windowEnd: "2026-12-13T00:00:00.000Z",
      }),
    ).rejects.toThrow(/non-negative|negative/i);
  });

  it("queries persisted engagement dashboard KPIs across time windows", async () => {
    const store = new InMemoryEngagementStore();
    const service = new EngagementAnalyticsService(createDryRunEngagementFetchers(), {
      rateLimiter: new InMemoryRateLimitBucket(),
      store,
      idempotency: new InMemoryEngagementIdempotencyStore(),
      outbox: new InMemoryEngagementOutbox(),
    });

    await service.ingest({
      idempotencyKey: "eng-dash-1",
      windowStart: "2026-12-01T00:00:00.000Z",
      windowEnd: "2026-12-13T00:00:00.000Z",
    });

    const xOnly = await service.getDashboardSummary({ platform: "x" });
    expect(xOnly.platforms).toHaveLength(1);
    expect(xOnly.platforms[0].platform).toBe("x");
    expect(xOnly.totalReach).toBeGreaterThan(0);
  });
});
