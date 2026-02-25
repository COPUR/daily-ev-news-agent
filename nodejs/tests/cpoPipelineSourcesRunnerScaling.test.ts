import { beforeEach, describe, expect, it, vi } from "vitest";

const buildPipelinePlanMock = vi.fn();
const applyPipelineSourceOutcomesMock = vi.fn();
const orchestratorRunMock = vi.fn();
const runWithRuntimeLeaseMock = vi.fn();
const getCpoEngineShardConfigMock = vi.fn();
const applyShardToPipelinePlanMock = vi.fn();

vi.mock("../src/services/cpoPricingEngine/service.js", () => ({
  cpoPricingEngineService: {
    buildPipelinePlan: buildPipelinePlanMock,
    applyPipelineSourceOutcomes: applyPipelineSourceOutcomesMock,
  },
}));

vi.mock("../src/services/cpoPricingEngine/tenantOrchestrator.js", () => ({
  CpoPricingTenantOrchestrator: class {
    run = orchestratorRunMock;
  },
}));

vi.mock("../src/services/runtimeLease.js", () => ({
  runWithRuntimeLease: runWithRuntimeLeaseMock,
}));

vi.mock("../src/services/cpoPricingEngine/scaling.js", () => ({
  getCpoEngineShardConfig: getCpoEngineShardConfigMock,
  applyShardToPipelinePlan: applyShardToPipelinePlanMock,
}));

vi.mock("../src/config/env.js", () => ({
  env: {
    LOG_LEVEL_RESOLVED: "info",
    CPO_PIPELINE_LOCK_ENABLED: true,
    CPO_PIPELINE_LOCK_TTL_MS: 600000,
    CPO_PIPELINE_LOCK_NAME: "cpo_pricing_pipeline_sources",
  },
}));

describe("runCpoPipelineFromSourceConfigs scaling", () => {
  beforeEach(() => {
    buildPipelinePlanMock.mockReset();
    applyPipelineSourceOutcomesMock.mockReset();
    orchestratorRunMock.mockReset();
    runWithRuntimeLeaseMock.mockReset();
    getCpoEngineShardConfigMock.mockReset();
    applyShardToPipelinePlanMock.mockReset();
  });

  it("skips execution when lease is already held by another replica", async () => {
    getCpoEngineShardConfigMock.mockReturnValue({
      instanceId: "node-a",
      shardCount: 2,
      shardIndex: 1,
    });
    const plan = {
      generatedAt: "2026-02-25T00:00:00.000Z",
      totalEnabledSources: 1,
      tenants: [{ tenantId: "tenant-b", cpoKeys: ["solarsarj"] }],
      sourceConfigs: [{ tenantId: "tenant-b", cpoKey: "solarsarj" }],
    };
    buildPipelinePlanMock.mockReturnValue(plan);
    applyShardToPipelinePlanMock.mockReturnValue({
      plan,
      filteredTenantIds: ["tenant-b"],
      droppedTenantIds: [],
    });
    runWithRuntimeLeaseMock.mockResolvedValue({
      acquired: false,
      leaseName: "cpo_pricing_pipeline_sources:shard:1/2",
      ownerId: "node-a",
      lockToken: null,
      expiresAt: null,
      reason: "lease_not_acquired",
      result: null,
    });

    const { runCpoPipelineFromSourceConfigs } = await import("../src/services/cpoPricingEngine/pipelineSourcesRunner.js");
    const result = await runCpoPipelineFromSourceConfigs({
      allowEmptyPlan: true,
      triggeredBy: "test",
    });

    expect(result.skipped).toBe(true);
    expect(result.run).toBeNull();
    expect(result.message).toMatch(/lease not acquired/i);
    expect(result.execution.leaseAcquired).toBe(false);
    expect(orchestratorRunMock).not.toHaveBeenCalled();
    expect(applyPipelineSourceOutcomesMock).not.toHaveBeenCalled();
  });

  it("runs only shard-scoped tenants and persists outcomes when lease acquired", async () => {
    getCpoEngineShardConfigMock.mockReturnValue({
      instanceId: "node-b",
      shardCount: 3,
      shardIndex: 2,
    });
    const basePlan = {
      generatedAt: "2026-02-25T00:00:00.000Z",
      totalEnabledSources: 2,
      tenants: [
        { tenantId: "tenant-a", cpoKeys: ["zes"] },
        { tenantId: "tenant-b", cpoKeys: ["solarsarj"] },
      ],
      sourceConfigs: [
        { tenantId: "tenant-a", cpoKey: "zes" },
        { tenantId: "tenant-b", cpoKey: "solarsarj" },
      ],
    };
    const shardPlan = {
      generatedAt: "2026-02-25T00:00:00.000Z",
      totalEnabledSources: 1,
      tenants: [{ tenantId: "tenant-b", cpoKeys: ["solarsarj"] }],
      sourceConfigs: [{ tenantId: "tenant-b", cpoKey: "solarsarj" }],
    };
    buildPipelinePlanMock.mockReturnValue(basePlan);
    applyShardToPipelinePlanMock.mockReturnValue({
      plan: shardPlan,
      filteredTenantIds: ["tenant-b"],
      droppedTenantIds: ["tenant-a"],
    });

    orchestratorRunMock.mockResolvedValue({
      startedAt: "2026-02-25T00:00:00.000Z",
      finishedAt: "2026-02-25T00:00:02.000Z",
      totalRequested: 1,
      totalScraped: 1,
      totalPersisted: 1,
      totalFailed: 0,
      totalPartial: 0,
      totalNotifications: 0,
      totalChangedLines: 0,
      netDeltaTlPerKwh: 0,
      maxAbsoluteDeltaPercent: null,
      tenants: [],
      sources: [
        {
          tenantId: "tenant-b",
          cpoKey: "solarsarj",
          status: "success",
          persisted: true,
          notifications: 0,
          changedLines: 0,
          netDeltaTlPerKwh: 0,
          maxAbsoluteDeltaPercent: null,
          error: null,
        },
      ],
    });

    runWithRuntimeLeaseMock.mockImplementation(async (input: { task: () => Promise<unknown> }) => ({
      acquired: true,
      leaseName: "cpo_pricing_pipeline_sources:shard:2/3",
      ownerId: "node-b",
      lockToken: "token-1",
      expiresAt: "2026-02-25T00:10:00.000Z",
      reason: "ok",
      result: await input.task(),
    }));

    const { runCpoPipelineFromSourceConfigs } = await import("../src/services/cpoPricingEngine/pipelineSourcesRunner.js");
    const result = await runCpoPipelineFromSourceConfigs({
      allowEmptyPlan: false,
      triggeredBy: "test",
    });

    expect(result.skipped).toBe(false);
    expect(result.plan.tenants).toEqual(shardPlan.tenants);
    expect(result.execution.shardCount).toBe(3);
    expect(result.execution.shardIndex).toBe(2);
    expect(result.execution.leaseAcquired).toBe(true);
    expect(orchestratorRunMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenants: shardPlan.tenants,
      }),
    );
    expect(applyPipelineSourceOutcomesMock).toHaveBeenCalledWith(result.run?.sources);
  });
});
