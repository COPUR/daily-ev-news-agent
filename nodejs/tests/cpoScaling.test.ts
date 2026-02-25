import { describe, expect, it } from "vitest";
import {
  applyShardToPipelinePlan,
  assignTenantToShard,
} from "../src/services/cpoPricingEngine/scaling.js";
import type {
  CpoPipelinePlan,
  CpoSourceConfigCollectionItem,
  CpoTenantDefinition,
} from "../src/services/cpoPricingEngine/types.js";

function sourceConfig(
  tenantId: string,
  cpoKey: string,
): CpoSourceConfigCollectionItem {
  return {
    id: `source_${cpoKey}`,
    cpoKey,
    cpoName: cpoKey.toUpperCase(),
    legalNameShort: null,
    tenantId,
    enabled: true,
    priority: 10,
    scraperKey: cpoKey,
    sourceType: "official",
    targetUrlHint: null,
    lastRunAt: null,
    lastRunStatus: null,
    lastRunMessage: null,
    createdAt: "2026-02-25T00:00:00.000Z",
    updatedAt: "2026-02-25T00:00:00.000Z",
  };
}

function tenant(tenantId: string, cpoKey: string): CpoTenantDefinition {
  return {
    tenantId,
    cpoKeys: [cpoKey],
  };
}

function plan(): CpoPipelinePlan {
  return {
    generatedAt: "2026-02-25T00:00:00.000Z",
    totalEnabledSources: 4,
    tenants: [
      tenant("alpha", "zes"),
      tenant("beta", "solarsarj"),
      tenant("gamma", "trugo"),
      tenant("delta", "esarj"),
    ],
    sourceConfigs: [
      sourceConfig("alpha", "zes"),
      sourceConfig("beta", "solarsarj"),
      sourceConfig("gamma", "trugo"),
      sourceConfig("delta", "esarj"),
    ],
  };
}

describe("cpo scaling", () => {
  it("assigns a stable shard index within range", () => {
    const first = assignTenantToShard("tenant-alpha", 8);
    const second = assignTenantToShard("tenant-alpha", 8);
    const third = assignTenantToShard("tenant-beta", 8);

    expect(first).toBe(second);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(8);
    expect(third).toBeGreaterThanOrEqual(0);
    expect(third).toBeLessThan(8);
  });

  it("filters a pipeline plan to the active shard", () => {
    const input = plan();
    const shardConfig = {
      instanceId: "node-a",
      shardCount: 2,
      shardIndex: 1,
    };

    const output = applyShardToPipelinePlan(input, shardConfig);
    expect(output.plan.tenants.length).toBeGreaterThan(0);
    expect(output.plan.tenants.length).toBeLessThan(input.tenants.length);
    expect(output.plan.totalEnabledSources).toBe(output.plan.sourceConfigs.length);
    expect(output.plan.tenants.every((item) => assignTenantToShard(item.tenantId, 2) === 1)).toBe(true);
    expect(output.droppedTenantIds.length).toBe(input.tenants.length - output.plan.tenants.length);
  });
});

