import crypto from "node:crypto";
import {
  ANOMALOUS_ENGAGEMENT_SPIKE_REASON,
  LEARNING_PLATFORMS,
  NEWS_SUBDOMAINS,
  SUBDOMAIN_LEARNING_LIMITS,
  type LearningPlatform,
  type NewsSubdomain,
  type QuarantinedEngagementSample,
  type SubdomainClassificationInput,
  type SubdomainEngagementSample,
  type SubdomainLearningOutboxEvent,
  type SubdomainLearningOutboxEventType,
  type SubdomainWeightDelta,
  type SubdomainWeightSnapshot,
} from "./types.js";

export class SubdomainLearningError extends Error {}

const SUBDOMAIN_PATTERNS: Array<[NewsSubdomain, RegExp]> = [
  ["apple", /\b(apple|carplay|cupertino|ios|iphone|watchos)\b/i],
  ["charging", /\b(charg(?:er|ing)|megawatt|supercharger|ccs2?|nacs|v2g)\b/i],
  [
    "regulation_tariffs",
    /\b(tariff|regulat(?:ion|ory)|subsid(?:y|ies)|policy|mandate|epa|euro\s*7|eu\b|customs)\b/i,
  ],
  ["ai", /\b(ai|llm|neural|vision-language|agentic|robotaxi|fsd|autonom(?:y|ous)|robotics)\b/i],
  ["software", /\b(software|firmware|ota|sdv|autosar|middleware|kernel)\b/i],
  ["tech", /\b(semiconductor|wafer|silicon\s*carbide|chip|compute|processor)\b/i],
  ["ev", /\b(ev|electric\s*vehicle|battery|solid-state|drivetrain|sedan|suv)\b/i],
];

/**
 * Classifies an article deterministically into one of the DEN-71 subdomains.
 */
export function classifyNewsSubdomain(input: SubdomainClassificationInput): NewsSubdomain {
  const combined = `${String(input.title ?? "")} ${String(input.summary ?? "")}`.trim();
  for (const [subdomain, pattern] of SUBDOMAIN_PATTERNS) {
    if (pattern.test(combined)) {
      return subdomain;
    }
  }
  return "other";
}

export function assertValidPlatform(value: unknown): LearningPlatform {
  const normalized = String(value ?? "").trim() as LearningPlatform;
  if (!LEARNING_PLATFORMS.includes(normalized)) {
    throw new SubdomainLearningError(`Unsupported platform: ${String(value)}`);
  }
  return normalized;
}

export function assertValidSubdomain(value: unknown): NewsSubdomain {
  const normalized = String(value ?? "").trim() as NewsSubdomain;
  if (!NEWS_SUBDOMAINS.includes(normalized)) {
    throw new SubdomainLearningError(`Unsupported subdomain: ${String(value)}`);
  }
  return normalized;
}

export function createInitialWeightsRecord(): Record<NewsSubdomain, number> {
  const record = {} as Record<NewsSubdomain, number>;
  for (const subdomain of NEWS_SUBDOMAINS) {
    record[subdomain] = SUBDOMAIN_LEARNING_LIMITS.defaultWeight;
  }
  return record;
}

export function createSeedSnapshot(
  platform: LearningPlatform,
  now: Date,
): SubdomainWeightSnapshot {
  return {
    platform,
    version: 1,
    weights: createInitialWeightsRecord(),
    reason: "initial_seed",
    sourceRunId: "seed-v1",
    rolledBackFromVersion: null,
    createdAt: now.toISOString(),
  };
}

function round6(value: number): number {
  return Number(value.toFixed(6));
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Computes bounded per-subdomain weight updates respecting step size, decay, floor/cap,
 * and minimum sample count rules.
 */
export function computeProposedDeltas(
  currentWeights: Record<NewsSubdomain, number>,
  platform: LearningPlatform,
  samples: SubdomainEngagementSample[],
): { deltas: SubdomainWeightDelta[]; nextWeights: Record<NewsSubdomain, number> } {
  if (!Array.isArray(samples)) {
    throw new SubdomainLearningError("samples must be an array.");
  }
  if (samples.length > SUBDOMAIN_LEARNING_LIMITS.maxSamplesPerRun) {
    throw new SubdomainLearningError(
      `samples exceeds maxSamplesPerRun (${SUBDOMAIN_LEARNING_LIMITS.maxSamplesPerRun}).`,
    );
  }

  const nextWeights = { ...currentWeights };
  const deltas: SubdomainWeightDelta[] = [];
  const seenSubdomains = new Set<NewsSubdomain>();

  for (const sample of samples) {
    const samplePlatform = assertValidPlatform(sample.platform);
    if (samplePlatform !== platform) {
      throw new SubdomainLearningError(
        `Sample platform '${samplePlatform}' does not match run platform '${platform}'.`,
      );
    }
    const subdomain = assertValidSubdomain(sample.subdomain);
    if (seenSubdomains.has(subdomain)) {
      throw new SubdomainLearningError(`Duplicate subdomain sample: ${subdomain}.`);
    }
    seenSubdomains.add(subdomain);

    if (!Number.isInteger(sample.sampleCount) || sample.sampleCount < 0) {
      throw new SubdomainLearningError(`sampleCount for '${subdomain}' must be a non-negative integer.`);
    }
    if (
      !Number.isFinite(sample.meanEngagementRate) ||
      sample.meanEngagementRate < 0 ||
      sample.meanEngagementRate > 1
    ) {
      throw new SubdomainLearningError(
        `meanEngagementRate for '${subdomain}' must be a finite number in [0, 1].`,
      );
    }

    const previousWeight = currentWeights[subdomain] ?? SUBDOMAIN_LEARNING_LIMITS.defaultWeight;
    if (sample.sampleCount < SUBDOMAIN_LEARNING_LIMITS.minSamples) {
      deltas.push({
        subdomain,
        sampleCount: sample.sampleCount,
        meanEngagementRate: sample.meanEngagementRate,
        previousWeight,
        proposedWeight: previousWeight,
        delta: 0,
        reason: "below_min_samples",
      });
      continue;
    }

    const decayedBase =
      previousWeight +
      (SUBDOMAIN_LEARNING_LIMITS.defaultWeight - previousWeight) * SUBDOMAIN_LEARNING_LIMITS.decayRate;
    const rawShift =
      (sample.meanEngagementRate - SUBDOMAIN_LEARNING_LIMITS.targetEngagementRate) *
      SUBDOMAIN_LEARNING_LIMITS.responseGain;
    const boundedCandidate = decayedBase + rawShift;
    const stepConstrained = clamp(
      boundedCandidate,
      previousWeight - SUBDOMAIN_LEARNING_LIMITS.maxStepSize,
      previousWeight + SUBDOMAIN_LEARNING_LIMITS.maxStepSize,
    );
    const proposedWeight = round6(
      clamp(
        stepConstrained,
        SUBDOMAIN_LEARNING_LIMITS.minWeight,
        SUBDOMAIN_LEARNING_LIMITS.maxWeight,
      ),
    );
    nextWeights[subdomain] = proposedWeight;
    deltas.push({
      subdomain,
      sampleCount: sample.sampleCount,
      meanEngagementRate: sample.meanEngagementRate,
      previousWeight,
      proposedWeight,
      delta: round6(proposedWeight - previousWeight),
      reason: "updated",
    });
  }

  return { deltas, nextWeights };
}

/**
 * Pre-execution metric anomaly detection: validates the full sample batch
 * atomically and filters engagement spikes exceeding 5x standard deviation
 * before subdomain weight calculations.
 */
export function filterAnomalousEngagementSamples(
  samples: SubdomainEngagementSample[],
  options: {
    runId: string;
    platform: LearningPlatform;
    now: Date;
    stdDevMultiplier?: number;
  },
): {
  accepted: SubdomainEngagementSample[];
  quarantined: QuarantinedEngagementSample[];
} {
  if (!Array.isArray(samples)) {
    throw new SubdomainLearningError("samples must be an array.");
  }
  if (samples.length > SUBDOMAIN_LEARNING_LIMITS.maxSamplesPerRun) {
    throw new SubdomainLearningError(
      `samples exceeds maxSamplesPerRun (${SUBDOMAIN_LEARNING_LIMITS.maxSamplesPerRun}).`,
    );
  }
  const platform = assertValidPlatform(options.platform);
  const multiplier = options.stdDevMultiplier ?? SUBDOMAIN_LEARNING_LIMITS.anomalyStdDevMultiplier;
  if (!Number.isFinite(multiplier) || multiplier <= 0) {
    throw new SubdomainLearningError("stdDevMultiplier must be a finite positive number.");
  }

  const seenSubdomains = new Set<NewsSubdomain>();
  const accepted: SubdomainEngagementSample[] = [];
  const quarantined: QuarantinedEngagementSample[] = [];

  for (const sample of samples) {
    const samplePlatform = assertValidPlatform(sample.platform);
    if (samplePlatform !== platform) {
      throw new SubdomainLearningError(
        `Sample platform '${samplePlatform}' does not match run platform '${platform}'.`,
      );
    }
    const subdomain = assertValidSubdomain(sample.subdomain);
    if (seenSubdomains.has(subdomain)) {
      throw new SubdomainLearningError(`Duplicate subdomain sample: ${subdomain}.`);
    }
    seenSubdomains.add(subdomain);

    if (!Number.isInteger(sample.sampleCount) || sample.sampleCount < 0) {
      throw new SubdomainLearningError(`sampleCount for '${subdomain}' must be a non-negative integer.`);
    }
    if (
      !Number.isFinite(sample.meanEngagementRate) ||
      sample.meanEngagementRate < 0 ||
      sample.meanEngagementRate > 1
    ) {
      throw new SubdomainLearningError(
        `meanEngagementRate for '${subdomain}' must be a finite number in [0, 1].`,
      );
    }

    const baselineMean = sample.baselineMean;
    const baselineStdDev = sample.baselineStdDev;
    if (baselineMean !== undefined && (!Number.isFinite(baselineMean) || baselineMean < 0 || baselineMean > 1)) {
      throw new SubdomainLearningError(
        `baselineMean for '${subdomain}' must be a finite number in [0, 1].`,
      );
    }
    if (baselineStdDev !== undefined && (!Number.isFinite(baselineStdDev) || baselineStdDev < 0)) {
      throw new SubdomainLearningError(
        `baselineStdDev for '${subdomain}' must be a finite non-negative number.`,
      );
    }

    if (typeof baselineMean === "number" && typeof baselineStdDev === "number") {
      const zeroVarianceSpike = baselineStdDev === 0 && sample.meanEngagementRate > baselineMean;
      const zScore = zeroVarianceSpike
        ? Math.max(round6((sample.meanEngagementRate - baselineMean) * 1_000_000), round6(multiplier + 1))
        : baselineStdDev > 0
          ? round6((sample.meanEngagementRate - baselineMean) / baselineStdDev)
          : 0;
      if (zeroVarianceSpike || zScore > multiplier) {
        quarantined.push({
          id: crypto.randomUUID(),
          runId: options.runId,
          platform,
          subdomain,
          sampleCount: sample.sampleCount,
          meanEngagementRate: sample.meanEngagementRate,
          baselineMean,
          baselineStdDev,
          zScore,
          reason: ANOMALOUS_ENGAGEMENT_SPIKE_REASON,
          quarantinedAt: options.now.toISOString(),
        });
        continue;
      }
    }
    accepted.push(sample);
  }

  return { accepted, quarantined };
}

export function buildSubdomainLearningOutboxEvent(
  type: SubdomainLearningOutboxEventType,
  subject: string,
  data: Record<string, unknown>,
  now: Date,
): SubdomainLearningOutboxEvent {
  return {
    specversion: "1.0",
    id: crypto.randomUUID(),
    source: "/den/services/subdomain-learning",
    type,
    subject,
    time: now.toISOString(),
    datacontenttype: "application/json",
    data,
  };
}
