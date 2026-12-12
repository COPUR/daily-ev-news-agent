import type { ChannelMode, ChannelPlatform } from "../channels/ports.js";
import type {
  EngagementOutboxEvent,
  IngestEngagementResult,
  NormalizedEngagementMetric,
  RateLimitDecision,
  RawPlatformMetricSnapshot,
} from "./types.js";

export interface EngagementMetricsFetcherPort {
  readonly platform: ChannelPlatform;
  readonly officialApi: string;
  fetchMetrics(input: {
    windowStart: string;
    windowEnd: string;
    dryRun: boolean;
  }): Promise<RawPlatformMetricSnapshot[]>;
}

export interface RateLimitBucketPort {
  consumeToken(
    key: string,
    options: { capacity: number; windowSeconds: number; now: Date },
  ): Promise<RateLimitDecision>;
}

export interface EngagementAnalyticsStorePort {
  saveSnapshots(snapshots: readonly NormalizedEngagementMetric[]): Promise<void>;
  listSnapshots(filter?: {
    platform?: ChannelPlatform;
    from?: string;
    to?: string;
  }): Promise<NormalizedEngagementMetric[]>;
}

export interface EngagementIdempotencyPort {
  findByKey(key: string): Promise<IngestEngagementResult | null>;
  save(key: string, result: IngestEngagementResult): Promise<void>;
}

export interface EngagementOutboxPort {
  enqueue(event: EngagementOutboxEvent): Promise<void>;
}

export interface EngagementChannelModePort {
  getChannelMode(platform: ChannelPlatform): Promise<ChannelMode>;
}
