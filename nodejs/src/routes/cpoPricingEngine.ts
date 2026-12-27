import { Router, type Request, type Response } from "express";
import { cpoPricingEngineService } from "../services/cpoPricingEngine/service.js";
import { CpoPricingTenantOrchestrator } from "../services/cpoPricingEngine/tenantOrchestrator.js";
import { runCpoPipelineFromSourceConfigs } from "../services/cpoPricingEngine/pipelineSourcesRunner.js";
import { applyShardToPipelinePlan, getCpoEngineShardConfig } from "../services/cpoPricingEngine/scaling.js";
import { env } from "../config/env.js";
import { runWithVerifiedTenantContext } from "../middleware/tenantContext.js";
import { logger } from "../utils/logger.js";

function parseBoolean(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return fallback;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

function parseLimit(value: unknown, fallback = 20): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(Math.floor(parsed), 200));
}

function normalizeCpoKeys(raw: unknown): string[] {
  const values = Array.isArray(raw)
    ? raw
    : String(raw || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  const keys = values
    .map((item) => String(item || "").trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(keys)];
}

function normalizeTenantIds(raw: unknown): string[] {
  const values = Array.isArray(raw)
    ? raw
    : String(raw || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  const keys = values
    .map((item) => String(item || "").trim())
    .filter(Boolean);
  return [...new Set(keys)];
}

function sendRouteError(reply: Response, error: unknown, fallbackStatus = 400) {
  const message = error instanceof Error ? error.message : String(error);
  const statusCode = Number((error as { statusCode?: number } | null | undefined)?.statusCode || 0);
  reply.status(statusCode >= 400 && statusCode <= 599 ? statusCode : fallbackStatus).json({
    detail: message,
  });
}

export function createCpoPricingEngineRouter() {
  const router = Router();

  router.get("/health", async (_request, reply) => {
    const stats = await cpoPricingEngineService.getStoreStats();
    reply.json({
      status: "ok",
      service: "cpo-pricing-engine",
      supportedCpos: cpoPricingEngineService.supportedCpos(),
      stats,
      utcTime: new Date().toISOString(),
    });
  });

  router.get("/schema", (_request, reply) => {
    reply.json(cpoPricingEngineService.getSchemaDescriptor());
  });

  router.get("/scaling", (_request, reply) => {
    const shard = getCpoEngineShardConfig();
    reply.json({
      service: "cpo-pricing-engine",
      instanceId: shard.instanceId,
      shardCount: shard.shardCount,
      shardIndex: shard.shardIndex,
      lockEnabled: env.CPO_PIPELINE_LOCK_ENABLED,
      lockTtlMs: env.CPO_PIPELINE_LOCK_TTL_MS,
      lockName: env.CPO_PIPELINE_LOCK_NAME,
      utcTime: new Date().toISOString(),
    });
  });

  router.get("/cpos", async (_request, reply) => {
    reply.json({
      items: await cpoPricingEngineService.listCpos(),
      supportedCpos: cpoPricingEngineService.supportedCpos(),
    });
  });

  router.get("/source-configs", async (request, reply) => {
    await runWithVerifiedTenantContext(request, reply, async (verifiedTenantId) => {
      const tenantId = verifiedTenantId || undefined;
      const includeDisabled = parseBoolean(request.query.includeDisabled, true);
      const items = await cpoPricingEngineService.listSourceConfigs({
        tenantId,
        includeDisabled,
      });
      reply.json({
        total: items.length,
        items,
      });
    });
  });

  router.put("/source-configs/:cpoKey", async (request, reply) => {
    const cpoKey = String(request.params.cpoKey || "").trim().toLowerCase();
    if (!cpoKey) {
      reply.status(400).json({ detail: "cpoKey is required." });
      return;
    }
    try {
      const item = await cpoPricingEngineService.upsertSourceConfig(cpoKey, {
        cpoName: (request.body as any)?.cpoName,
        tenantId: (request.body as any)?.tenantId,
        enabled: (request.body as any)?.enabled,
        priority: (request.body as any)?.priority,
        scraperKey: (request.body as any)?.scraperKey,
        sourceType: (request.body as any)?.sourceType,
        targetUrlHint: (request.body as any)?.targetUrlHint,
      });
      reply.json(item);
    } catch (error) {
      sendRouteError(reply, error);
    }
  });

  router.post("/source-configs/:cpoKey/toggle", async (request, reply) => {
    const cpoKey = String(request.params.cpoKey || "").trim().toLowerCase();
    const enabled = parseBoolean(request.query.enabled ?? (request.body as any)?.enabled, true);
    if (!cpoKey) {
      reply.status(400).json({ detail: "cpoKey is required." });
      return;
    }
    try {
      const item = await cpoPricingEngineService.toggleSourceConfig(cpoKey, enabled);
      reply.json(item);
    } catch (error) {
      sendRouteError(reply, error);
    }
  });

  router.get("/pipeline/sources/plan", async (request, reply) => {
    await runWithVerifiedTenantContext(request, reply, async (verifiedTenantId) => {
      const tenantIds = verifiedTenantId ? [verifiedTenantId] : [];
      const cpoKeys = normalizeCpoKeys(request.query.cpoKeys);
      const includeDisabled = parseBoolean(request.query.includeDisabled, false);
      const basePlan = await cpoPricingEngineService.buildPipelinePlan({
        tenantIds,
        cpoKeys,
        includeDisabled,
      });
      const shard = getCpoEngineShardConfig();
      const scoped = applyShardToPipelinePlan(basePlan, shard);
      reply.json({
        ...scoped.plan,
        execution: {
          instanceId: shard.instanceId,
          shardCount: shard.shardCount,
          shardIndex: shard.shardIndex,
          droppedTenantCountByShard: scoped.droppedTenantIds.length,
        },
      });
    });
  });

  router.get("/cpos/:cpoKey/latest", async (request, reply) => {
    const cpoKey = String(request.params.cpoKey || "").trim().toLowerCase();
    if (!cpoKey) {
      reply.status(400).json({ detail: "cpoKey is required." });
      return;
    }

    const latest = await cpoPricingEngineService.getLatestByCpo(cpoKey);
    if (!latest) {
      reply.status(404).json({ detail: `No persisted records for cpoKey=${cpoKey}` });
      return;
    }

    reply.json(latest);
  });

  router.get("/cpos/:cpoKey/history", async (request, reply) => {
    const cpoKey = String(request.params.cpoKey || "").trim().toLowerCase();
    if (!cpoKey) {
      reply.status(400).json({ detail: "cpoKey is required." });
      return;
    }
    const limit = parseLimit(request.query.limit, 20);
    const history = await cpoPricingEngineService.getHistoryByCpo(cpoKey, limit);
    reply.json({
      cpoKey,
      limit,
      total: history.length,
      items: history,
    });
  });

  router.get("/cpos/:cpoKey/comparison/latest", async (request, reply) => {
    const cpoKey = String(request.params.cpoKey || "").trim().toLowerCase();
    if (!cpoKey) {
      reply.status(400).json({ detail: "cpoKey is required." });
      return;
    }
    const result = await cpoPricingEngineService.getLatestComparisonByCpo(cpoKey);
    if (!result) {
      reply.status(404).json({ detail: `No comparison found for cpoKey=${cpoKey}` });
      return;
    }
    reply.json(result);
  });

  router.get("/notifications", async (request, reply) => {
    const cpoKey = String(request.query.cpoKey || "").trim().toLowerCase() || undefined;
    const includeAcknowledged = parseBoolean(request.query.includeAcknowledged, false);
    const items = await cpoPricingEngineService.listNotifications(cpoKey, includeAcknowledged);
    reply.json({
      cpoKey: cpoKey || null,
      includeAcknowledged,
      total: items.length,
      items,
    });
  });

  router.post("/notifications/:notificationId/ack", async (request, reply) => {
    const notificationId = String(request.params.notificationId || "").trim();
    if (!notificationId) {
      reply.status(400).json({ detail: "notificationId is required." });
      return;
    }
    const item = await cpoPricingEngineService.acknowledgeNotification(notificationId);
    if (!item) {
      reply.status(404).json({ detail: `Notification not found: ${notificationId}` });
      return;
    }
    reply.json(item);
  });

  router.post("/cpos/:cpoKey/review", async (request: Request, reply: Response) => {
    const cpoKey = String(request.params.cpoKey || "").trim().toLowerCase();
    const persist = parseBoolean((request.body as any)?.persist, true);
    const strictInvariants = parseBoolean((request.body as any)?.strictInvariants, false);
    if (!cpoKey) {
      reply.status(400).json({ detail: "cpoKey is required." });
      return;
    }

    try {
      logger.info({ cpoKey, persist, strictInvariants }, "cpo_review_requested");
      const result = await cpoPricingEngineService.reviewSingle(cpoKey, {
        persist,
        strictInvariants,
      });
      logger.info(
        {
          cpoKey,
          status: result.status,
          lineCount: result.review?.lines?.length ?? 0,
          violationCount: result.invariantViolations.length,
          notificationCount: result.notifications.length,
        },
        "cpo_review_completed",
      );
      reply.json(result);
    } catch (error) {
      sendRouteError(reply, error);
    }
  });

  router.post("/review/batch", async (request: Request, reply: Response) => {
    const persist = parseBoolean((request.body as any)?.persist, true);
    const strictInvariants = parseBoolean((request.body as any)?.strictInvariants, false);
    const cpoKeys = normalizeCpoKeys((request.body as any)?.cpoKeys);
    try {
      const result = await cpoPricingEngineService.reviewBatch(cpoKeys, {
        persist,
        strictInvariants,
      });
      reply.json(result);
    } catch (error) {
      sendRouteError(reply, error);
    }
  });

  router.post("/pipeline/tenants/run", async (request: Request, reply: Response) => {
    const tenants = Array.isArray((request.body as any)?.tenants) ? (request.body as any).tenants : [];
    const scraperConcurrency = Number((request.body as any)?.scraperConcurrency || 4);
    const aggregatorConcurrency = Number((request.body as any)?.aggregatorConcurrency || 2);
    const strictInvariants = parseBoolean((request.body as any)?.strictInvariants, false);
    const timeoutMs = Number((request.body as any)?.timeoutMs || 120000);

    try {
      const orchestrator = new CpoPricingTenantOrchestrator();
      const result = await orchestrator.run({
        tenants,
        scraperConcurrency,
        aggregatorConcurrency,
        strictInvariants,
        timeoutMs,
      });
      reply.json(result);
    } catch (error) {
      sendRouteError(reply, error);
    }
  });

  router.post("/pipeline/sources/run", async (request: Request, reply: Response) => {
    const tenantIds = normalizeTenantIds((request.body as any)?.tenantIds);
    const cpoKeys = normalizeCpoKeys((request.body as any)?.cpoKeys);
    const scraperConcurrency = Number((request.body as any)?.scraperConcurrency || 4);
    const aggregatorConcurrency = Number((request.body as any)?.aggregatorConcurrency || 2);
    const strictInvariants = parseBoolean((request.body as any)?.strictInvariants, false);
    const timeoutMs = Number((request.body as any)?.timeoutMs || 120000);

    try {
      const output = await runCpoPipelineFromSourceConfigs({
        tenantIds,
        cpoKeys,
        scraperConcurrency,
        aggregatorConcurrency,
        strictInvariants,
        timeoutMs,
        allowEmptyPlan: false,
        triggeredBy: "route:/cpo-pricing-engine/pipeline/sources/run",
      });
      reply.json(output);
    } catch (error) {
      sendRouteError(reply, error);
    }
  });

  router.get("/results/latest", async (request, reply) => {
    await runWithVerifiedTenantContext(request, reply, async (verifiedTenantId) => {
      const tenantId = verifiedTenantId || undefined;
      const cpoKeys = normalizeCpoKeys(request.query.cpoKeys);
      const includeDisabled = parseBoolean(request.query.includeDisabled, true);
      const items = await cpoPricingEngineService.buildLatestResults({
        tenantId,
        cpoKeys,
        includeDisabled,
      });
      reply.json({
        total: items.length,
        items,
      });
    });
  });

  return router;
}
