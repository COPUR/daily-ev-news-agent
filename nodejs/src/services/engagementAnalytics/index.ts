export {
  ENGAGEMENT_ANALYTICS_ASYNCAPI_CONTRACT,
  ENGAGEMENT_ANALYTICS_OPENAPI_CONTRACT,
} from "./contracts.js";
export {
  DEFAULT_PLATFORM_RATE_LIMITS,
  EngagementAnalyticsError,
  aggregateGrowthAndCohortKpis,
  assertValidAnalyticsPlatforms,
  buildEngagementCloudEvent,
  isoWeekCohortKey,
  normalizePlatformSnapshot,
  validateIngestionWindow,
  type EngagementAnalyticsErrorCode,
} from "./domain.js";
export {
  InMemoryEngagementIdempotencyStore,
  InMemoryEngagementOutbox,
  InMemoryEngagementStore,
  InMemoryRateLimitBucket,
  RedisRateLimitBucket,
  createDryRunEngagementFetchers,
  type MinimalRedisRateClient,
} from "./adapters.js";
export { EngagementAnalyticsService } from "./service.js";
export type {
  EngagementAnalyticsStorePort,
  EngagementChannelModePort,
  EngagementIdempotencyPort,
  EngagementMetricsFetcherPort,
  EngagementOutboxPort,
  RateLimitBucketPort,
} from "./ports.js";
export {
  ENGAGEMENT_OFFICIAL_API,
  type CohortKpi,
  type EngagementCloudEventsHeaders,
  type EngagementDashboardSummary,
  type EngagementIngestedEventPayload,
  type EngagementOutboxEvent,
  type IngestEngagementCommand,
  type IngestEngagementResult,
  type NormalizedEngagementMetric,
  type PlatformGrowthKpi,
  type RateLimitConfig,
  type RateLimitDecision,
  type RawPlatformMetricSnapshot,
} from "./types.js";
