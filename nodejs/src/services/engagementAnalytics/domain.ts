import { SUPPORTED_CHANNEL_PLATFORMS, type ChannelPlatform } from "../channels/ports.js";
import { createCanonicalEventEnvelope } from "../eventing/envelope.js";
import { containsPublishingSecret } from "../newsPublishing/guardrails.js";
import {
  ENGAGEMENT_OFFICIAL_API,
  type CohortKpi,
  type EngagementDashboardSummary,
  type EngagementOutboxEvent,
  type NormalizedEngagementMetric,
  type PlatformGrowthKpi,
  type RateLimitConfig,
  type RawPlatformMetricSnapshot,
} from "./types.js";

const MAX_WINDOW_DAYS = 90;

export const DEFAULT_PLATFORM_RATE_LIMITS: Record<ChannelPlatform, RateLimitConfig> = {
  x: { capacity: 15, windowSeconds: 900 },
  youtube: { capacity: 60, windowSeconds: 60 },
  tiktok: { capacity: 30, windowSeconds: 60 },
  instagram: { capacity: 50, windowSeconds: 3600 },
};

export type EngagementAnalyticsErrorCode =
  | "invalid_engagement_input"
  | "rate_limit_exceeded"
  | "missing_metrics_fetcher";

export class EngagementAnalyticsError extends Error {
  readonly statusCode: number;
  readonly code: EngagementAnalyticsErrorCode;

  constructor(statusCode: number, code: EngagementAnalyticsErrorCode, message: string) {
    super(message);
    this.name = "EngagementAnalyticsError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function validateIngestionWindow(windowStartRaw: string, windowEndRaw: string): { startIso: string; endIso: string } {
  const startMs = Date.parse(String(windowStartRaw || "").trim());
  const endMs = Date.parse(String(windowEndRaw || "").trim());
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
    throw new EngagementAnalyticsError(400, "invalid_engagement_input", "windowStart and windowEnd must be valid ISO dates");
  }
  if (startMs >= endMs) {
    throw new EngagementAnalyticsError(400, "invalid_engagement_input", "windowStart must be earlier than windowEnd");
  }
  const days = (endMs - startMs) / 86_400_000;
  if (days > MAX_WINDOW_DAYS) {
    throw new EngagementAnalyticsError(400, "invalid_engagement_input", `Window cannot exceed ${MAX_WINDOW_DAYS} days`);
  }
  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
  };
}

export function assertValidAnalyticsPlatforms(platforms?: ChannelPlatform[]): ChannelPlatform[] {
  const selected = Array.isArray(platforms) && platforms.length > 0 ? platforms : [...SUPPORTED_CHANNEL_PLATFORMS];
  const valid = new Set<string>(SUPPORTED_CHANNEL_PLATFORMS);
  for (const platform of selected) {
    if (!valid.has(platform)) {
      throw new EngagementAnalyticsError(400, "invalid_engagement_input", `Unsupported analytics platform '${String(platform)}'`);
    }
  }
  return [...new Set(selected)];
}

export function isoWeekCohortKey(isoDate: string): string {
  const date = new Date(isoDate);
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function assertNonNegativeMetric(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new EngagementAnalyticsError(400, "invalid_engagement_input", `${label} must be a non-negative finite number`);
  }
  return value;
}

function assertSafeIdentifier(value: unknown, label: string): string {
  const clean = typeof value === "string" ? value.trim() : "";
  if (!clean || containsPublishingSecret(clean)) {
    throw new EngagementAnalyticsError(400, "invalid_engagement_input", `${label} must be a non-empty safe identifier`);
  }
  return clean;
}

/** Validates, sanitizes, and normalizes one official platform metric snapshot. */
export function normalizePlatformSnapshot(
  platform: ChannelPlatform,
  raw: RawPlatformMetricSnapshot,
): NormalizedEngagementMetric {
  const externalPostId = assertSafeIdentifier(raw.externalPostId, `${platform}.externalPostId`);
  const contentId = assertSafeIdentifier(raw.contentId, `${platform}.contentId`);
  const publishedMs = Date.parse(String(raw.publishedAt || "").trim());
  if (Number.isNaN(publishedMs)) {
    throw new EngagementAnalyticsError(400, "invalid_engagement_input", `${platform}.publishedAt must be an ISO timestamp`);
  }
  const publishedAt = new Date(publishedMs).toISOString();

  const views = assertNonNegativeMetric(raw.views, `${platform}.views`);
  const likes = assertNonNegativeMetric(raw.likes, `${platform}.likes`);
  const comments = assertNonNegativeMetric(raw.comments, `${platform}.comments`);
  const shares = assertNonNegativeMetric(raw.shares, `${platform}.shares`);
  const reach = assertNonNegativeMetric(raw.reach, `${platform}.reach`);
  const followers =
    raw.followersAtSnapshot === undefined
      ? null
      : assertNonNegativeMetric(raw.followersAtSnapshot, `${platform}.followersAtSnapshot`);

  const engagements = likes + comments + shares;
  const denominator = Math.max(reach, views, 1);
  const engagementRate = Number((engagements / denominator).toFixed(4));
  const cohortKey = raw.cohortWeek?.trim() || isoWeekCohortKey(publishedAt);

  return {
    platform,
    officialApi: ENGAGEMENT_OFFICIAL_API[platform],
    externalPostId,
    contentId,
    publishedAt,
    cohortKey,
    impressionsOrViews: views,
    likes,
    comments,
    shares,
    reach,
    engagementRate,
    followersAtSnapshot: followers,
  };
}

/** Aggregates per-platform growth KPIs and weekly cohorts for dashboard reporting (NEWS-19). */
export function aggregateGrowthAndCohortKpis(
  snapshots: readonly NormalizedEngagementMetric[],
  windowStart: string,
  windowEnd: string,
): EngagementDashboardSummary {
  const platformBuckets = new Map<ChannelPlatform, NormalizedEngagementMetric[]>();
  const cohortBuckets = new Map<string, NormalizedEngagementMetric[]>();
  const contentScore = new Map<string, number>();

  let totalReach = 0;
  let totalEngagements = 0;

  for (const item of snapshots) {
    const pList = platformBuckets.get(item.platform) ?? [];
    pList.push(item);
    platformBuckets.set(item.platform, pList);

    const cList = cohortBuckets.get(item.cohortKey) ?? [];
    cList.push(item);
    cohortBuckets.set(item.cohortKey, cList);

    const engagements = item.likes + item.comments + item.shares;
    totalReach += item.reach;
    totalEngagements += engagements;
    contentScore.set(item.contentId, (contentScore.get(item.contentId) ?? 0) + engagements);
  }

  const platforms: PlatformGrowthKpi[] = [];
  for (const [platform, items] of platformBuckets.entries()) {
    const sorted = [...items].sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
    const totalViews = sorted.reduce((s, r) => s + r.impressionsOrViews, 0);
    const totalLikes = sorted.reduce((s, r) => s + r.likes, 0);
    const totalComments = sorted.reduce((s, r) => s + r.comments, 0);
    const totalShares = sorted.reduce((s, r) => s + r.shares, 0);
    const platReach = sorted.reduce((s, r) => s + r.reach, 0);
    const avgEngagementRate = Number(
      (sorted.reduce((s, r) => s + r.engagementRate, 0) / Math.max(sorted.length, 1)).toFixed(4),
    );
    const followerSeries = sorted.map((r) => r.followersAtSnapshot).filter((v): v is number => v !== null);
    const followerDelta =
      followerSeries.length >= 2 ? followerSeries[followerSeries.length - 1] - followerSeries[0] : 0;
    const growthRatePct =
      followerSeries.length >= 2 && followerSeries[0] > 0
        ? Number(((followerDelta / followerSeries[0]) * 100).toFixed(2))
        : 0;

    platforms.push({
      platform,
      postsCount: sorted.length,
      totalViews,
      totalLikes,
      totalComments,
      totalShares,
      totalReach: platReach,
      avgEngagementRate,
      followerDelta,
      growthRatePct,
    });
  }

  const cohorts: CohortKpi[] = [...cohortBuckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([cohortKey, items]) => {
      const cohortReach = items.reduce((s, r) => s + r.reach, 0);
      const cohortEngagements = items.reduce((s, r) => s + r.likes + r.comments + r.shares, 0);
      const avgEngagementRate = Number(
        (items.reduce((s, r) => s + r.engagementRate, 0) / Math.max(items.length, 1)).toFixed(4),
      );
      return {
        cohortKey,
        postsCount: items.length,
        platforms: [...new Set(items.map((r) => r.platform))],
        totalReach: cohortReach,
        totalEngagements: cohortEngagements,
        avgEngagementRate,
      };
    });

  const topContentIds = [...contentScore.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([contentId]) => contentId);

  const overallEngagementRate = totalReach > 0 ? Number((totalEngagements / totalReach).toFixed(4)) : 0;

  return {
    windowStart,
    windowEnd,
    totalReach,
    totalEngagements,
    overallEngagementRate,
    platforms,
    cohorts,
    topContentIds,
  };
}

/** Builds CloudEvents 1.0 outbox event for `engagement.metrics.ingested.v1`. */
export function buildEngagementCloudEvent(args: {
  idempotencyKey: string;
  windowStart: string;
  windowEnd: string;
  dryRun: boolean;
  ingestedCount: number;
  platforms: ChannelPlatform[];
  dashboard: EngagementDashboardSummary;
  offset: number;
  now: Date;
}): EngagementOutboxEvent {
  const occurredAt = args.now.toISOString();
  const subject = args.platforms.join(",");
  const envelope = createCanonicalEventEnvelope({
    topic: "engagement.metrics.ingested.v1",
    key: subject || "all",
    aggregateId: subject || "all",
    correlationId: args.idempotencyKey,
    idempotencyKey: args.idempotencyKey,
    eventIdPrefix: "eng_",
    schemaVersion: 1,
    aggregateVersion: null,
    offset: args.offset,
    occurredAt,
    payload: {
      windowStart: args.windowStart,
      windowEnd: args.windowEnd,
      dryRun: args.dryRun,
      ingestedCount: args.ingestedCount,
      platforms: args.platforms,
      totalReach: args.dashboard.totalReach,
      totalEngagements: args.dashboard.totalEngagements,
    },
  });
  return {
    ...envelope,
    headers: {
      ce_specversion: "1.0",
      ce_id: envelope.eventId,
      ce_source: "daily-ev-news-agent/engagement-analytics",
      ce_type: "engagement.metrics.ingested.v1",
      ce_subject: subject,
      ce_time: occurredAt,
      ce_datacontenttype: "application/json",
    },
  };
}
