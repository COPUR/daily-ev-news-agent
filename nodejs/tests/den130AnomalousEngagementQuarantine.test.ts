import { describe, expect, it, vi } from "vitest";
import {
  ANOMALOUS_ENGAGEMENT_SPIKE_REASON,
  SUBDOMAIN_LEARNING_LIMITS,
  SubdomainLearningService,
  createInMemorySubdomainLearningPorts,
  filterAnomalousEngagementSamples,
  type SubdomainEngagementSample,
} from "../src/services/subdomainLearning/index.js";

describe("DEN-130 pre-execution anomalous engagement spike quarantine", () => {
  it("filters engagement spikes > 5x std-dev before subdomain weight calculations", () => {
    const samples: SubdomainEngagementSample[] = [
      {
        platform: "x",
        subdomain: "ev",
        sampleCount: 15,
        meanEngagementRate: 0.045,
        baselineMean: 0.04,
        baselineStdDev: 0.005,
      },
      {
        platform: "x",
        subdomain: "charging",
        sampleCount: 15,
        meanEngagementRate: 0.12, // (0.12 - 0.04) / 0.005 = 16 > 5x std-dev
        baselineMean: 0.04,
        baselineStdDev: 0.005,
      },
    ];

    const { accepted, quarantined } = filterAnomalousEngagementSamples(samples, {
      runId: "run-1",
      platform: "x",
      now: new Date("2026-12-28T05:00:00.000Z"),
    });

    expect(SUBDOMAIN_LEARNING_LIMITS.anomalyStdDevMultiplier).toBe(5);
    expect(accepted).toHaveLength(1);
    expect(accepted[0].subdomain).toBe("ev");
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0].subdomain).toBe("charging");
    expect(quarantined[0].reason).toBe(ANOMALOUS_ENGAGEMENT_SPIKE_REASON);
    expect(quarantined[0].zScore).toBeGreaterThan(5);
  });

  it("quarantines all-anomalous run, stores audit record, emits news.subdomain.metrics_quarantined.v1, and retains active snapshot", async () => {
    const ports = createInMemorySubdomainLearningPorts();
    const saveVersionSpy = vi.spyOn(ports.repo, "saveVersion");
    const service = new SubdomainLearningService(ports.repo, ports.outbox);

    const before = await service.getActiveWeights("x");
    const result = await service.runLearningLoop({
      runId: "den130-all-anomalous",
      idempotencyKey: "idem-den130-1",
      platform: "x",
      dryRun: false,
      samples: [
        {
          platform: "x",
          subdomain: "ai",
          sampleCount: 25,
          meanEngagementRate: 0.9,
          baselineMean: 0.04,
          baselineStdDev: 0.01,
        },
      ],
    });

    expect(result.applied).toBe(false);
    expect(result.deltas).toHaveLength(0);
    expect(result.quarantinedSamples).toHaveLength(1);
    expect(result.quarantinedSamples[0].reason).toBe("ANOMALOUS_ENGAGEMENT_SPIKE_EXCEEDED");
    expect(result.snapshot.version).toBe(before.version);
    expect(result.snapshot.weights).toEqual(before.weights);
    expect(saveVersionSpy).not.toHaveBeenCalled();

    const storedAudit = await ports.repo.listQuarantinedSamples("x");
    expect(storedAudit).toHaveLength(1);
    expect(storedAudit[0].reason).toBe("ANOMALOUS_ENGAGEMENT_SPIKE_EXCEEDED");
    expect(storedAudit[0].subdomain).toBe("ai");

    const eventTypes = ports.outboxEvents().map((e) => e.type);
    expect(eventTypes).toEqual(["news.subdomain.metrics_quarantined.v1"]);
  });

  it("quarantines only anomalous spikes in mixed runs while applying clean samples", async () => {
    const ports = createInMemorySubdomainLearningPorts();
    const service = new SubdomainLearningService(ports.repo, ports.outbox);
    const before = await service.getActiveWeights("x");

    const result = await service.runLearningLoop({
      runId: "den130-mixed",
      idempotencyKey: "idem-den130-2",
      platform: "x",
      dryRun: false,
      samples: [
        {
          platform: "x",
          subdomain: "ev",
          sampleCount: 20,
          meanEngagementRate: 0.06,
          baselineMean: 0.04,
          baselineStdDev: 0.01, // z = 2.0 <= 5
        },
        {
          platform: "x",
          subdomain: "charging",
          sampleCount: 20,
          meanEngagementRate: 0.5,
          baselineMean: 0.04,
          baselineStdDev: 0.01, // z = 46 > 5
        },
      ],
    });

    expect(result.applied).toBe(true);
    expect(result.quarantinedSamples).toHaveLength(1);
    expect(result.quarantinedSamples[0].subdomain).toBe("charging");
    expect(result.deltas.map((d) => d.subdomain)).toEqual(["ev"]);
    expect(result.snapshot.weights.charging).toBe(before.weights.charging);
    expect(result.snapshot.weights.ev).not.toBe(before.weights.ev);

    const eventTypes = ports.outboxEvents().map((e) => e.type);
    expect(eventTypes).toEqual([
      "news.subdomain.metrics_quarantined.v1",
      "den.learning.weights.applied.v1",
    ]);
  });

  it("enforces exact 5x boundary, quarantines zero-variance spikes with finite zScore, and rejects malformed inputs atomically", async () => {
    const now = new Date("2026-12-28T05:00:00.000Z");

    // Exact 5.0x std-dev boundary is accepted; zero-variance equal mean is accepted; zero-variance spike is quarantined with finite zScore
    const boundary = filterAnomalousEngagementSamples(
      [
        {
          platform: "x",
          subdomain: "ev",
          sampleCount: 15,
          meanEngagementRate: 0.09, // (0.09 - 0.04) / 0.01 = 5.0 (not > 5)
          baselineMean: 0.04,
          baselineStdDev: 0.01,
        },
        {
          platform: "x",
          subdomain: "tech",
          sampleCount: 15,
          meanEngagementRate: 0.04,
          baselineMean: 0.04,
          baselineStdDev: 0,
        },
        {
          platform: "x",
          subdomain: "charging",
          sampleCount: 15,
          meanEngagementRate: 0.12,
          baselineMean: 0.04,
          baselineStdDev: 0,
        },
      ],
      { runId: "run-boundary", platform: "x", now },
    );

    expect(boundary.accepted.map((s) => s.subdomain)).toEqual(["ev", "tech"]);
    expect(boundary.quarantined).toHaveLength(1);
    expect(boundary.quarantined[0].subdomain).toBe("charging");
    expect(Number.isFinite(boundary.quarantined[0].zScore)).toBe(true);
    expect(boundary.quarantined[0].zScore).toBeGreaterThan(5);

    // Cross-platform mismatch must throw
    expect(() =>
      filterAnomalousEngagementSamples(
        [
          {
            platform: "youtube",
            subdomain: "ev",
            sampleCount: 15,
            meanEngagementRate: 0.9,
            baselineMean: 0.04,
            baselineStdDev: 0.01,
          },
        ],
        { runId: "run-cross-platform", platform: "x", now },
      ),
    ).toThrow(/platform/i);

    // Duplicate subdomain split across normal + spike must throw
    expect(() =>
      filterAnomalousEngagementSamples(
        [
          {
            platform: "x",
            subdomain: "ev",
            sampleCount: 15,
            meanEngagementRate: 0.05,
            baselineMean: 0.04,
            baselineStdDev: 0.01,
          },
          {
            platform: "x",
            subdomain: "ev",
            sampleCount: 15,
            meanEngagementRate: 0.9,
            baselineMean: 0.04,
            baselineStdDev: 0.01,
          },
        ],
        { runId: "run-dup", platform: "x", now },
      ),
    ).toThrow(/duplicate subdomain/i);

    // Invalid meanEngagementRate, baselineStdDev, stdDevMultiplier, and maxSamplesPerRun overflow must throw
    expect(() =>
      filterAnomalousEngagementSamples(
        [
          {
            platform: "x",
            subdomain: "ev",
            sampleCount: 15,
            meanEngagementRate: Number.NaN,
            baselineMean: 0.04,
            baselineStdDev: 0.01,
          },
        ],
        { runId: "run-nan", platform: "x", now },
      ),
    ).toThrow(/meanEngagementRate/i);

    expect(() =>
      filterAnomalousEngagementSamples(
        [
          {
            platform: "x",
            subdomain: "ev",
            sampleCount: 15,
            meanEngagementRate: 0.05,
            baselineMean: 0.04,
            baselineStdDev: -0.01,
          },
        ],
        { runId: "run-neg-std", platform: "x", now },
      ),
    ).toThrow(/baselineStdDev/i);

    expect(() =>
      filterAnomalousEngagementSamples([], {
        runId: "run-bad-mult",
        platform: "x",
        now,
        stdDevMultiplier: 0,
      }),
    ).toThrow(/stdDevMultiplier/i);

    // Atomic validation in runLearningLoop: an invalid second sample must NOT persist quarantined records or outbox events from the first sample
    const ports = createInMemorySubdomainLearningPorts();
    const service = new SubdomainLearningService(ports.repo, ports.outbox);
    await expect(
      service.runLearningLoop({
        runId: "run-atomic-fail",
        idempotencyKey: "idem-atomic-fail",
        platform: "x",
        dryRun: false,
        samples: [
          {
            platform: "x",
            subdomain: "charging",
            sampleCount: 20,
            meanEngagementRate: 0.9,
            baselineMean: 0.04,
            baselineStdDev: 0.01,
          },
          {
            platform: "x",
            subdomain: "ev",
            sampleCount: -1,
            meanEngagementRate: 0.05,
          },
        ],
      }),
    ).rejects.toThrow(/sampleCount/i);

    expect(await ports.repo.listQuarantinedSamples("x")).toHaveLength(0);
    expect(ports.outboxEvents()).toHaveLength(0);
  });

  it("replays quarantined runs idempotently without duplicating audit records or outbox events and isolates platforms", async () => {
    const ports = createInMemorySubdomainLearningPorts();
    const service = new SubdomainLearningService(ports.repo, ports.outbox);

    const command = {
      runId: "den130-idem-run",
      idempotencyKey: "idem-den130-replay",
      platform: "x" as const,
      dryRun: false,
      samples: [
        {
          platform: "x" as const,
          subdomain: "ai" as const,
          sampleCount: 20,
          meanEngagementRate: 0.85,
          baselineMean: 0.04,
          baselineStdDev: 0.01,
        },
      ],
    };

    const first = await service.runLearningLoop(command);
    const second = await service.runLearningLoop(command);

    expect(second).toEqual(first);
    expect(await ports.repo.listQuarantinedSamples("x")).toHaveLength(1);
    expect(await ports.repo.listQuarantinedSamples("youtube")).toHaveLength(0);
    expect(ports.outboxEvents()).toHaveLength(1);

    // Verify ring-buffer eviction cap and defensive cloning
    const overflowRecords = Array.from(
      { length: SUBDOMAIN_LEARNING_LIMITS.maxQuarantinedAuditRecords + 5 },
      (_, idx) => ({
        ...first.quarantinedSamples[0],
        id: `cap-${idx}`,
      }),
    );
    await ports.repo.saveQuarantinedSamples(overflowRecords);
    const listed = await ports.repo.listQuarantinedSamples("x");
    expect(listed).toHaveLength(SUBDOMAIN_LEARNING_LIMITS.maxQuarantinedAuditRecords);
    listed[0].subdomain = "other";
    const listedAgain = await ports.repo.listQuarantinedSamples("x");
    expect(listedAgain[0].subdomain).toBe("ai");
  });
});
