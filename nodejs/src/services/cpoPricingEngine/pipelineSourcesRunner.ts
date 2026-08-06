import { cpoPricingEngineService } from "./service.js";
import { CpoPricingTenantOrchestrator } from "./tenantOrchestrator.js";
import { logger } from "../../utils/logger.js";
import { env } from "../../config/env.js";
import { runWithRuntimeLease } from "../runtimeLease.js";
import { applyShardToPipelinePlan, getCpoEngineShardConfig } from "./scaling.js";
import type { CpoPipelinePlan, CpoTenantPipelineRunResult } from "./types.js";

export type CpoPipelineSourcesRunRequest = {
  tenantIds?: string[];
  cpoKeys?: string[];
  scraperConcurrency?: number;
  aggregatorConcurrency?: number;
  strictInvariants?: boolean;
  timeoutMs?: number;
  allowEmptyPlan?: boolean;
  triggeredBy?: string;
};

export type CpoPipelineSourcesRunResult = {
  plan: CpoPipelinePlan;
  run: CpoTenantPipelineRunResult | null;
  skipped: boolean;
  message: string | null;
  execution: {
    instanceId: string;
    shardCount: number;
    shardIndex: number;
    leaseName: string;
    leaseAcquired: boolean;
    lockEnabled: boolean;
    lockTtlMs: number;
  };
};

function normalizeTenantIds(raw: string[] | null | undefined): string[] {
  const values = Array.isArray(raw) ? raw : [];
  const keys = values
    .map((item) => String(item || "").trim())
    .filter(Boolean);
  return [...new Set(keys)];
}

function normalizeCpoKeys(raw: string[] | null | undefined): string[] {
  const values = Array.isArray(raw) ? raw : [];
  const keys = values
    .map((item) => String(item || "").trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(keys)];
}

export async function runCpoPipelineFromSourceConfigs(
  request: CpoPipelineSourcesRunRequest = {},
): Promise<CpoPipelineSourcesRunResult> {
  const tenantIds = normalizeTenantIds(request.tenantIds);
  const cpoKeys = normalizeCpoKeys(request.cpoKeys);
  const scraperConcurrency = Number(request.scraperConcurrency || 4);
  const aggregatorConcurrency = Number(request.aggregatorConcurrency || 2);
  const strictInvariants = Boolean(request.strictInvariants);
  const timeoutMs = Number(request.timeoutMs || 120000);
  const triggeredBy = String(request.triggeredBy || "manual").trim() || "manual";
  const shard = getCpoEngineShardConfig();

  const basePlan = await cpoPricingEngineService.buildPipelinePlan({
    tenantIds,
    cpoKeys,
    includeDisabled: false,
  });
  const { plan, droppedTenantIds } = applyShardToPipelinePlan(basePlan, shard);
  const lockEnabled = env.CPO_PIPELINE_LOCK_ENABLED !== false;
  const lockTtlMs = Math.max(Number(env.CPO_PIPELINE_LOCK_TTL_MS || 600000), timeoutMs + 15_000);
  const lockNameBase = String(env.CPO_PIPELINE_LOCK_NAME || "cpo_pricing_pipeline_sources")
    .trim()
    || "cpo_pricing_pipeline_sources";
  const lockName = `${lockNameBase}:shard:${shard.shardIndex}/${shard.shardCount}`;

  logger.info(
    {
      triggeredBy,
      instanceId: shard.instanceId,
      shardCount: shard.shardCount,
      shardIndex: shard.shardIndex,
      requestedTenantFilterCount: tenantIds.length,
      requestedCpoFilterCount: cpoKeys.length,
      plannedTenantCountBeforeShard: basePlan.tenants.length,
      plannedSourceCountBeforeShard: basePlan.sourceConfigs.length,
      plannedTenantCount: plan.tenants.length,
      plannedSourceCount: plan.sourceConfigs.length,
      droppedTenantCountByShard: droppedTenantIds.length,
      scraperConcurrency,
      aggregatorConcurrency,
      strictInvariants,
      timeoutMs,
      lockName,
      lockEnabled,
      lockTtlMs,
    },
    "cpo_pipeline_sources_run_requested",
  );

  if (!plan.tenants.length) {
    const message = "No enabled CPO source config found for requested filters.";
    logger.info(
      {
        triggeredBy,
        message,
      },
      "cpo_pipeline_sources_run_skipped",
    );
    if (request.allowEmptyPlan) {
      return {
        plan,
        run: null,
        skipped: true,
        message,
        execution: {
          instanceId: shard.instanceId,
          shardCount: shard.shardCount,
          shardIndex: shard.shardIndex,
          leaseName: lockName,
          leaseAcquired: false,
          lockEnabled,
          lockTtlMs,
        },
      };
    }
    throw new Error(message);
  }

  const leased = await runWithRuntimeLease({
    leaseName: lockName,
    ttlMs: lockTtlMs,
    enabled: lockEnabled,
    task: async () => {
      const orchestrator = new CpoPricingTenantOrchestrator();
      const run = await orchestrator.run({
        tenants: plan.tenants,
        scraperConcurrency,
        aggregatorConcurrency,
        strictInvariants,
        timeoutMs,
      });
      await cpoPricingEngineService.applyPipelineSourceOutcomes(run.sources);
      return run;
    },
  });

  if (!leased.acquired || !leased.result) {
    const message =
      "CPO pipeline lease not acquired. Another replica is processing this shard.";
    logger.info(
      {
        triggeredBy,
        instanceId: shard.instanceId,
        shardCount: shard.shardCount,
        shardIndex: shard.shardIndex,
        leaseName: lockName,
      },
      "cpo_pipeline_sources_run_skipped_locked",
    );
    if (request.allowEmptyPlan) {
      return {
        plan,
        run: null,
        skipped: true,
        message,
        execution: {
          instanceId: shard.instanceId,
          shardCount: shard.shardCount,
          shardIndex: shard.shardIndex,
          leaseName: lockName,
          leaseAcquired: false,
          lockEnabled,
          lockTtlMs,
        },
      };
    }
    const conflictError = new Error(message) as Error & { statusCode?: number };
    conflictError.statusCode = 409;
    throw conflictError;
  }

  const run = leased.result;

  logger.info(
    {
      triggeredBy,
      instanceId: shard.instanceId,
      shardCount: shard.shardCount,
      shardIndex: shard.shardIndex,
      totalRequested: run.totalRequested,
      totalPersisted: run.totalPersisted,
      totalFailed: run.totalFailed,
      totalNotifications: run.totalNotifications,
      totalChangedLines: run.totalChangedLines,
      maxAbsoluteDeltaPercent: run.maxAbsoluteDeltaPercent,
    },
    "cpo_pipeline_sources_run_completed",
  );

  return {
    plan,
    run,
    skipped: false,
    message: null,
    execution: {
      instanceId: shard.instanceId,
      shardCount: shard.shardCount,
      shardIndex: shard.shardIndex,
      leaseName: lockName,
      leaseAcquired: true,
      lockEnabled,
      lockTtlMs,
    },
  };
}
