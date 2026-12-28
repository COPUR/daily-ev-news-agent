export const NEWS_SUBDOMAINS = [
  "ev",
  "charging",
  "regulation_tariffs",
  "ai",
  "tech",
  "apple",
  "software",
  "other",
] as const;

export type NewsSubdomain = (typeof NEWS_SUBDOMAINS)[number];

export const LEARNING_PLATFORMS = ["x", "youtube", "instagram", "tiktok"] as const;
export type LearningPlatform = (typeof LEARNING_PLATFORMS)[number];

export const ANOMALOUS_ENGAGEMENT_SPIKE_REASON = "ANOMALOUS_ENGAGEMENT_SPIKE_EXCEEDED" as const;

export const SUBDOMAIN_LEARNING_LIMITS = {
  defaultWeight: 1.0,
  minWeight: 0.2,
  maxWeight: 5.0,
  maxStepSize: 0.25,
  minSamples: 5,
  decayRate: 0.05,
  targetEngagementRate: 0.04,
  responseGain: 3.0,
  anomalyStdDevMultiplier: 5,
  maxSamplesPerRun: 64,
  maxHistoryPerPlatform: 100,
  maxOutboxEvents: 256,
  maxQuarantinedAuditRecords: 500,
} as const;

export type SubdomainClassificationInput = {
  title: string;
  summary?: string;
};

export type SubdomainEngagementSample = {
  platform: LearningPlatform;
  subdomain: NewsSubdomain;
  sampleCount: number;
  meanEngagementRate: number;
  baselineMean?: number;
  baselineStdDev?: number;
};

export type QuarantinedEngagementSample = {
  id: string;
  runId: string;
  platform: LearningPlatform;
  subdomain: NewsSubdomain;
  sampleCount: number;
  meanEngagementRate: number;
  baselineMean: number;
  baselineStdDev: number;
  zScore: number;
  reason: typeof ANOMALOUS_ENGAGEMENT_SPIKE_REASON;
  quarantinedAt: string;
};

export type SubdomainWeightSnapshot = {
  platform: LearningPlatform;
  version: number;
  weights: Record<NewsSubdomain, number>;
  reason: string;
  sourceRunId: string;
  rolledBackFromVersion: number | null;
  createdAt: string;
};

export type SubdomainWeightDeltaReason = "updated" | "below_min_samples";

export type SubdomainWeightDelta = {
  subdomain: NewsSubdomain;
  sampleCount: number;
  meanEngagementRate: number;
  previousWeight: number;
  proposedWeight: number;
  delta: number;
  reason: SubdomainWeightDeltaReason;
};

export type RunLearningLoopCommand = {
  runId: string;
  idempotencyKey: string;
  platform: LearningPlatform;
  samples: SubdomainEngagementSample[];
  dryRun?: boolean;
};

export type LearningLoopRunResult = {
  runId: string;
  idempotencyKey: string;
  platform: LearningPlatform;
  dryRun: boolean;
  applied: boolean;
  deltas: SubdomainWeightDelta[];
  quarantinedSamples: QuarantinedEngagementSample[];
  snapshot: SubdomainWeightSnapshot;
  createdAt: string;
};

export type RollbackWeightsCommand = {
  idempotencyKey: string;
  platform: LearningPlatform;
  targetVersion: number;
  reason: string;
};

export type SubdomainLearningOutboxEventType =
  | "den.learning.weights.proposed.v1"
  | "den.learning.weights.applied.v1"
  | "den.learning.weights.rolled_back.v1"
  | "news.subdomain.metrics_quarantined.v1";

export type SubdomainLearningOutboxEvent = {
  specversion: "1.0";
  id: string;
  source: "/den/services/subdomain-learning";
  type: SubdomainLearningOutboxEventType;
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: Record<string, unknown>;
};
