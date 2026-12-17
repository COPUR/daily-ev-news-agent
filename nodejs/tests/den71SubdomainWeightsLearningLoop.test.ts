import { describe, expect, it, vi } from "vitest";
import {
  NEWS_SUBDOMAINS,
  SUBDOMAIN_LEARNING_LIMITS,
  SubdomainLearningError,
  SubdomainLearningService,
  classifyNewsSubdomain,
  createInMemorySubdomainLearningPorts,
  type SubdomainEngagementSample,
} from "../src/services/subdomainLearning/index.js";
import { rankAndPickCandidates } from "../src/services/cherryPickThread/index.js";

describe("DEN-71 per-subdomain taxonomy, engagement weights & learning loop", () => {
  it("classifies stories deterministically across all configured DEN-71 subdomains", () => {
    expect(NEWS_SUBDOMAINS).toEqual([
      "ev",
      "charging",
      "regulation_tariffs",
      "ai",
      "tech",
      "apple",
      "software",
      "other",
    ]);

    expect(classifyNewsSubdomain({ title: "800V DC fast charging hub launches", summary: "CCS2 NACS" })).toBe("charging");
    expect(classifyNewsSubdomain({ title: "EU import tariff regulation for EVs", summary: "Subsidy rule" })).toBe(
      "regulation_tariffs",
    );
    expect(classifyNewsSubdomain({ title: "LLM vision-language agentic model for robotics", summary: "Neural" })).toBe(
      "ai",
    );
    expect(classifyNewsSubdomain({ title: "Apple CarPlay next-gen EV cluster integration", summary: "Cupertino" })).toBe(
      "apple",
    );
    expect(classifyNewsSubdomain({ title: "OTA SDV firmware kernel release", summary: "AUTOSAR middleware" })).toBe(
      "software",
    );
    expect(classifyNewsSubdomain({ title: "Solid-state battery EV sedan launches", summary: "800km range" })).toBe("ev");
    expect(classifyNewsSubdomain({ title: "Semiconductor silicon carbide wafer fab", summary: "Hardware chip" })).toBe(
      "tech",
    );
    expect(classifyNewsSubdomain({ title: "Weekly editorial roundup", summary: "General announcements" })).toBe(
      "other",
    );
  });

  it("enforces dry-run default, bounded step/floor/cap/decay, min-sample threshold, and idempotent replay", async () => {
    const ports = createInMemorySubdomainLearningPorts();
    const saveSpy = vi.spyOn(ports.repo, "saveVersion");
    const service = new SubdomainLearningService(ports.repo, ports.outbox);

    const samples: SubdomainEngagementSample[] = [
      { platform: "x", subdomain: "charging", sampleCount: 20, meanEngagementRate: 0.12 },
      { platform: "x", subdomain: "ai", sampleCount: 2, meanEngagementRate: 0.25 }, // below min samples
      { platform: "x", subdomain: "ev", sampleCount: 15, meanEngagementRate: 0.005 }, // decay downward
    ];

    const dryRun = await service.runLearningLoop({
      runId: "den71-dry-1",
      idempotencyKey: "idem-den71-unit-1",
      platform: "x",
      samples,
    });
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.applied).toBe(false);
    expect(saveSpy).toHaveBeenCalledTimes(0);

    const aiDelta = dryRun.deltas.find((d) => d.subdomain === "ai");
    expect(aiDelta?.reason).toBe("below_min_samples");
    expect(aiDelta?.proposedWeight).toBe(aiDelta?.previousWeight);

    const chargingDelta = dryRun.deltas.find((d) => d.subdomain === "charging");
    expect(chargingDelta!.proposedWeight).toBeGreaterThan(chargingDelta!.previousWeight);
    expect(chargingDelta!.proposedWeight - chargingDelta!.previousWeight).toBeLessThanOrEqual(
      SUBDOMAIN_LEARNING_LIMITS.maxStepSize,
    );
    expect(chargingDelta!.proposedWeight).toBeLessThanOrEqual(SUBDOMAIN_LEARNING_LIMITS.maxWeight);

    const evDelta = dryRun.deltas.find((d) => d.subdomain === "ev");
    expect(evDelta!.proposedWeight).toBeLessThan(evDelta!.previousWeight);
    expect(evDelta!.proposedWeight).toBeGreaterThanOrEqual(SUBDOMAIN_LEARNING_LIMITS.minWeight);

    const applied = await service.runLearningLoop({
      runId: "den71-apply-1",
      idempotencyKey: "idem-den71-unit-2",
      platform: "x",
      samples,
      dryRun: false,
    });
    const replayed = await service.runLearningLoop({
      runId: "den71-apply-1",
      idempotencyKey: "idem-den71-unit-2",
      platform: "x",
      samples,
      dryRun: false,
    });
    expect(applied.applied).toBe(true);
    expect(applied.snapshot.version).toBe(2);
    expect(replayed.snapshot.version).toBe(2);
    expect(saveSpy).toHaveBeenCalledTimes(1); // I/O budget: 1 write across replay
    expect(ports.outboxEvents().map((e) => e.type)).toEqual([
      "den.learning.weights.proposed.v1",
      "den.learning.weights.applied.v1",
    ]);
  });

  it("supports weight version history rollback, feeds DEN-S2 cherry-pick scoring, and enforces kill-switch & bounds", async () => {
    const ports = createInMemorySubdomainLearningPorts();
    const service = new SubdomainLearningService(ports.repo, ports.outbox);

    await service.runLearningLoop({
      runId: "den71-live-2",
      idempotencyKey: "idem-den71-unit-3",
      platform: "x",
      samples: [{ platform: "x", subdomain: "charging", sampleCount: 30, meanEngagementRate: 0.14 }],
      dryRun: false,
    });

    const activeWeights = await service.readWeightsForCherryPick("x");
    const picked = rankAndPickCandidates(
      [
        {
          articleId: "item-charging",
          title: "Megawatt corridor update",
          summary: "Summary A",
          sourceName: "GridEV",
          sourceUrl: "https://gridev.example/a",
          subdomain: "charging",
          trendVelocity: 4.0,
          sourceQuality: 0.7,
        },
        {
          articleId: "item-ev",
          title: "Sedan trim color",
          summary: "Summary B",
          sourceName: "AutoWire",
          sourceUrl: "https://autowire.example/b",
          subdomain: "ev",
          trendVelocity: 4.0,
          sourceQuality: 0.7,
        },
      ],
      activeWeights,
      2,
    );
    expect(picked[0].articleId).toBe("item-charging");

    const rolled = await service.rollbackWeights({
      idempotencyKey: "idem-den71-unit-4",
      platform: "x",
      targetVersion: 1,
      reason: "revert after regression",
    });
    expect(rolled.version).toBe(3);
    expect(rolled.weights.charging).toBe(1.0);
    expect((await service.listWeightHistory("x")).length).toBe(3);

    const disabledService = new SubdomainLearningService(ports.repo, ports.outbox, {
      envSource: { SUBDOMAIN_LEARNING_ENABLED: "false" },
    });
    await expect(
      disabledService.runLearningLoop({
        runId: "den71-off",
        idempotencyKey: "idem-den71-unit-5",
        platform: "x",
        samples: [],
      }),
    ).rejects.toThrow(SubdomainLearningError);
  });

  it("validates error bounds, replay on rollback, and custom repo fallback seeding", async () => {
    const ports = createInMemorySubdomainLearningPorts();
    const service = new SubdomainLearningService(ports.repo, ports.outbox);

    await expect(service.getActiveWeights("threads" as never)).rejects.toThrow(SubdomainLearningError);
    await expect(
      service.runLearningLoop({
        runId: "",
        idempotencyKey: "idem-bad-run",
        platform: "x",
        samples: [],
      }),
    ).rejects.toThrow(SubdomainLearningError);

    await expect(
      service.runLearningLoop({
        runId: "r-plat",
        idempotencyKey: "idem-plat",
        platform: "x",
        samples: [{ platform: "youtube", subdomain: "ev", sampleCount: 10, meanEngagementRate: 0.05 }],
      }),
    ).rejects.toThrow(SubdomainLearningError);

    await expect(
      service.runLearningLoop({
        runId: "r-dup",
        idempotencyKey: "idem-dup-sub",
        platform: "x",
        samples: [
          { platform: "x", subdomain: "ev", sampleCount: 10, meanEngagementRate: 0.05 },
          { platform: "x", subdomain: "ev", sampleCount: 12, meanEngagementRate: 0.06 },
        ],
      }),
    ).rejects.toThrow(SubdomainLearningError);

    await expect(
      service.runLearningLoop({
        runId: "r-bad-sub",
        idempotencyKey: "idem-bad-sub",
        platform: "x",
        samples: [{ platform: "x", subdomain: "unknown" as never, sampleCount: 10, meanEngagementRate: 0.05 }],
      }),
    ).rejects.toThrow(SubdomainLearningError);

    await expect(
      service.runLearningLoop({
        runId: "r-bad-rate",
        idempotencyKey: "idem-bad-rate",
        platform: "x",
        samples: [{ platform: "x", subdomain: "ev", sampleCount: 10, meanEngagementRate: 1.5 }],
      }),
    ).rejects.toThrow(SubdomainLearningError);

    await expect(
      service.runLearningLoop({
        runId: "r-bad-count",
        idempotencyKey: "idem-bad-count",
        platform: "x",
        samples: [{ platform: "x", subdomain: "ev", sampleCount: -1, meanEngagementRate: 0.05 }],
      }),
    ).rejects.toThrow(SubdomainLearningError);

    await expect(
      service.rollbackWeights({
        idempotencyKey: "idem-rb-missing",
        platform: "x",
        targetVersion: 99,
        reason: "bad version",
      }),
    ).rejects.toThrow(SubdomainLearningError);

    const firstRollback = await service.rollbackWeights({
      idempotencyKey: "idem-rb-same",
      platform: "x",
      targetVersion: 1,
      reason: "reset",
    });
    const secondRollback = await service.rollbackWeights({
      idempotencyKey: "idem-rb-same",
      platform: "x",
      targetVersion: 1,
      reason: "reset",
    });
    expect(secondRollback.version).toBe(firstRollback.version);
  });
});
