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
});
