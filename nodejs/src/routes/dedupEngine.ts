import { Router } from "express";
import { dedupEngineService } from "../services/dedupEngine/index.js";

function parseDays(value: unknown, fallback = 3): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(Math.floor(parsed), 30));
}

function sendRouteError(reply: any, error: unknown, fallbackStatus = 400) {
  const message = error instanceof Error ? error.message : String(error);
  const statusCode = Number((error as { statusCode?: number } | null | undefined)?.statusCode || 0);
  reply.status(statusCode >= 400 && statusCode <= 599 ? statusCode : fallbackStatus).json({
    detail: message,
  });
}

export function createDedupEngineRouter() {
  const router = Router();

  router.get("/health", async (_request, reply) => {
    reply.json({
      status: "ok",
      service: "dedup-engine",
      latestRun: await dedupEngineService.getLatestRun(),
      stats: await dedupEngineService.getStats(),
      utcTime: new Date().toISOString(),
    });
  });

  router.get("/schema", (_request, reply) => {
    reply.json(dedupEngineService.getSchemaDescriptor());
  });

  router.get("/runs/latest", async (_request, reply) => {
    const latest = await dedupEngineService.getLatestRun();
    if (!latest) {
      reply.status(404).json({ detail: "No dedup run found." });
      return;
    }
    reply.json(latest);
  });

  router.post("/runs", async (request, reply) => {
    const days = parseDays((request.body as any)?.days ?? request.query.days, 3);
    const triggerRaw = String((request.body as any)?.trigger || "api").trim().toLowerCase();
    const trigger = triggerRaw === "pipeline" ? "pipeline" : triggerRaw === "manual" ? "manual" : "api";
    try {
      const run = await dedupEngineService.runRecent(days, {
        trigger,
      });
      reply.json(run);
    } catch (error) {
      sendRouteError(reply, error);
    }
  });

  return router;
}
