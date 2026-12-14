import type { ChannelMode, ChannelPlatform } from "../channels/ports.js";
import type { CanonicalEventEnvelope } from "../eventing/envelope.js";

export const ENGAGEMENT_OFFICIAL_API: Record<ChannelPlatform, string> = {
  x: "X API v2",
  youtube: "YouTube Data API v3",
  tiktok: "TikTok Content Posting API",
  instagram: "Instagram Graph API",
};

export interface RateLimitConfig {
  capacity: number;
  windowSeconds: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  resetAt: string;
  limit: number;
}

export interface RawPlatformMetricSnapshot {
  externalPostId: string;
  contentId: string;
  publishedAt: string;
  views: number;
  likes: number;
  comments: number;
  shares: number;
  reach: number;
  followersAtSnapshot?: number;
  cohortWeek?: string;
}

export interface NormalizedEngagementMetric {
  platform: ChannelPlatform;
  officialApi: string;
  externalPostId: string;
  contentId: string;
  publishedAt: string;
  cohortKey: string;
  impressionsOrViews: number;
  likes: number;
  comments: number;
  shares: number;
  reach: number;
  engagementRate: number;
  followersAtSnapshot: number | null;
}

export interface PlatformGrowthKpi {
  platform: ChannelPlatform;
  postsCount: number;
  totalViews: number;
  totalLikes: number;
  totalComments: number;
  totalShares: number;
  totalReach: number;
  avgEngagementRate: number;
  followerDelta: number;
  growthRatePct: number;
}

export interface CohortKpi {
  cohortKey: string;
  postsCount: number;
  platforms: ChannelPlatform[];
  totalReach: number;
  totalEngagements: number;
  avgEngagementRate: number;
}

export interface EngagementDashboardSummary {
  windowStart: string;
  windowEnd: string;
  totalReach: number;
  totalEngagements: number;
  overallEngagementRate: number;
  platforms: PlatformGrowthKpi[];
  cohorts: CohortKpi[];
  topContentIds: string[];
}

export interface IngestEngagementCommand {
  idempotencyKey: string;
  platforms?: ChannelPlatform[];
  windowStart: string;
  windowEnd: string;
  forceDryRun?: boolean;
}

export interface EngagementCloudEventsHeaders {
  ce_specversion: "1.0";
  ce_id: string;
  ce_source: "daily-ev-news-agent/engagement-analytics";
  ce_type: "engagement.metrics.ingested.v1";
  ce_subject: string;
  ce_time: string;
  ce_datacontenttype: "application/json";
}

export interface EngagementIngestedEventPayload {
  windowStart: string;
  windowEnd: string;
  dryRun: boolean;
  ingestedCount: number;
  platforms: ChannelPlatform[];
  totalReach: number;
  totalEngagements: number;
}

export type EngagementOutboxEvent = CanonicalEventEnvelope<
  EngagementIngestedEventPayload,
  "engagement.metrics.ingested.v1"
> & {
  headers: EngagementCloudEventsHeaders;
};

export interface IngestEngagementResult {
  ingestedCount: number;
  dryRun: boolean;
  deduplicated: boolean;
  channelModes: Record<ChannelPlatform, ChannelMode>;
  rateLimits: Partial<Record<ChannelPlatform, RateLimitDecision>>;
  dashboard: EngagementDashboardSummary;
  outboxEvent: EngagementOutboxEvent;
}
