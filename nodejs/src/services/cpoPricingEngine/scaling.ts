import crypto from "node:crypto";
import os from "node:os";
import { env } from "../../config/env.js";
import type { CpoPipelinePlan } from "./types.js";

export type CpoEngineShardConfig = {
  instanceId: string;
  shardCount: number;
  shardIndex: number;
};

function normalizePositiveInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.floor(parsed));
}

function normalizeShardIndex(value: unknown, shardCount: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 0;
  const numeric = Math.floor(parsed);
  if (numeric < 0) return 0;
  if (numeric >= shardCount) return shardCount - 1;
  return numeric;
}

export function getCpoEngineShardConfig(): CpoEngineShardConfig {
  const shardCount = normalizePositiveInt(env.CPO_ENGINE_SHARD_COUNT, 1);
  const shardIndex = normalizeShardIndex(env.CPO_ENGINE_SHARD_INDEX, shardCount);
  const instanceId =
    String(env.CPO_ENGINE_INSTANCE_ID || "").trim()
    || `${process.env.HOSTNAME || os.hostname()}-${process.pid}`;
  return {
    instanceId,
    shardCount,
    shardIndex,
  };
}

export function assignTenantToShard(tenantIdRaw: string, shardCountRaw: number): number {
  const shardCount = normalizePositiveInt(shardCountRaw, 1);
  if (shardCount <= 1) return 0;
  const tenantId = String(tenantIdRaw || "").trim().toLowerCase() || "default";
  const digest = crypto.createHash("sha1").update(tenantId).digest();
  const bucket = digest.readUInt32BE(0);
  return bucket % shardCount;
}

export function applyShardToPipelinePlan(
  plan: CpoPipelinePlan,
  shardConfig: CpoEngineShardConfig,
): {
  plan: CpoPipelinePlan;
  filteredTenantIds: string[];
  droppedTenantIds: string[];
} {
  const sourceConfigs = Array.isArray(plan.sourceConfigs) ? plan.sourceConfigs : [];
  const tenants = Array.isArray(plan.tenants) ? plan.tenants : [];
  if (shardConfig.shardCount <= 1) {
    return {
      plan,
      filteredTenantIds: tenants.map((item) => item.tenantId),
      droppedTenantIds: [],
    };
  }

  const filteredTenants = tenants.filter((tenant) => {
    const assigned = assignTenantToShard(tenant.tenantId, shardConfig.shardCount);
    return assigned === shardConfig.shardIndex;
  });
  const filteredTenantSet = new Set(filteredTenants.map((tenant) => tenant.tenantId));
  const filteredSourceConfigs = sourceConfigs.filter((config) => filteredTenantSet.has(config.tenantId));
  const droppedTenantIds = tenants
    .map((tenant) => tenant.tenantId)
    .filter((tenantId) => !filteredTenantSet.has(tenantId));

  return {
    plan: {
      ...plan,
      totalEnabledSources: filteredSourceConfigs.length,
      tenants: filteredTenants,
      sourceConfigs: filteredSourceConfigs,
    },
    filteredTenantIds: filteredTenants.map((tenant) => tenant.tenantId),
    droppedTenantIds,
  };
}

