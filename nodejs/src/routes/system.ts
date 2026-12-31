import { Router } from "express";
import { systemObservabilityService, type SystemObservabilityService } from "../services/systemObservability/index.js";

export interface SystemRouterDependencies {
  service?: Pick<SystemObservabilityService, "listLogsPage" | "listRecentLogs" | "getMetrics" | "getRecoverySummary">;
}

export function createSystemRouter(dependencies: SystemRouterDependencies = {}) {
  const router = Router();
  const resolveService = () => dependencies.service ?? systemObservabilityService();

  router.get("/system/logs/page", async (request, reply) => {
    reply.json(await resolveService().listLogsPage({
      limit: request.query.limit,
      offset: request.query.offset,
      sortBy: request.query.sortBy,
      sortDir: request.query.sortDir,
      runId: request.query.runId,
      level: request.query.level,
      step: request.query.step,
      sourceId: request.query.sourceId,
    }));
  });

  router.get("/system/logs/recent", async (request, reply) => {
    reply.json(await resolveService().listRecentLogs({
      limit: request.query.limit,
      runId: request.query.runId,
      level: request.query.level,
      step: request.query.step,
      sourceId: request.query.sourceId,
    }));
  });

  router.get("/system/metrics", async (request, reply) => {
    reply.json(await resolveService().getMetrics(request.query.days));
  });

  router.get("/system/recovery", async (request, reply) => {
    reply.json(await resolveService().getRecoverySummary(request.query.days));
  });

  return router;
}
