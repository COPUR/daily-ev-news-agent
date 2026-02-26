import { Router } from "express";
import { RunStatus, type Prisma } from "@prisma/client";
import { prisma } from "../db/client.js";
import { parseJson } from "./http.js";

function parseSortDir(value: unknown): Prisma.SortOrder {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "asc" ? "asc" : "desc";
}

function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim();
  return raw && allowed.has(raw) ? raw : fallback;
}

export function createSystemRouter() {
  const router = Router();

  router.get("/system/logs/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 200), 2000));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const sortBy = parseSortBy(request.query.sortBy, new Set(["ts", "level", "step", "sourceId"]), "ts");
    const sortDir = parseSortDir(request.query.sortDir);

    const where: Prisma.PipelineLogWhereInput = {};
    if (request.query.runId) where.runId = String(request.query.runId);
    if (request.query.level) where.level = String(request.query.level);
    if (request.query.step) where.step = String(request.query.step);
    if (request.query.sourceId) where.sourceId = Number(request.query.sourceId);

    const orderBy: Prisma.PipelineLogOrderByWithRelationInput[] = [];
    if (sortBy === "level") {
      orderBy.push({ level: sortDir }, { ts: "desc" });
    } else if (sortBy === "step") {
      orderBy.push({ step: sortDir }, { ts: "desc" });
    } else if (sortBy === "sourceId") {
      orderBy.push({ sourceId: sortDir }, { ts: "desc" });
    } else {
      orderBy.push({ ts: sortDir }, { id: "desc" });
    }

    const [rows, total] = await Promise.all([
      prisma.pipelineLog.findMany({ where, orderBy, take: limit, skip: offset }),
      prisma.pipelineLog.count({ where }),
    ]);

    reply.json({
      items: rows.map((row) => ({ ...row, payloadJson: parseJson(row.payloadJson, null) })),
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
    });
  });

  router.get("/system/logs/recent", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 200), 2000));
    const where: Prisma.PipelineLogWhereInput = {};
    if (request.query.runId) where.runId = String(request.query.runId);
    if (request.query.level) where.level = String(request.query.level);
    if (request.query.step) where.step = String(request.query.step);
    if (request.query.sourceId !== undefined) {
      const sourceId = Number(request.query.sourceId);
      if (Number.isFinite(sourceId) && sourceId > 0) {
        where.sourceId = sourceId;
      }
    }
    const rows = await prisma.pipelineLog.findMany({ where, orderBy: { ts: "desc" }, take: limit });
    reply.json(rows.map((row) => ({ ...row, payloadJson: parseJson(row.payloadJson, null) })));
  });

  router.get("/system/metrics", async (request, reply) => {
    const days = Math.max(1, Math.min(Number(request.query.days ?? 14), 90));
    const cutoff = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000);

    const [articles, runs, logs] = await Promise.all([
      prisma.article.findMany({ where: { createdAt: { gte: cutoff } }, select: { createdAt: true, topic: true, status: true } }),
      prisma.pipelineRun.findMany({ where: { startedAt: { gte: cutoff } }, select: { startedAt: true, status: true, summaryJson: true } }),
      prisma.pipelineLog.findMany({ where: { ts: { gte: cutoff } }, select: { level: true } }),
    ]);

    const byDay = new Map<string, { articles: number; success: number; failed: number }>();
    const topicDist = new Map<string, number>();
    const statusDist = new Map<string, number>();
    const levelDist = new Map<string, number>();

    for (let idx = 0; idx < days; idx += 1) {
      const day = new Date(cutoff.getTime() + idx * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      byDay.set(day, { articles: 0, success: 0, failed: 0 });
    }

    for (const article of articles) {
      const day = article.createdAt.toISOString().slice(0, 10);
      const bucket = byDay.get(day);
      if (bucket) bucket.articles += 1;
      topicDist.set(article.topic, (topicDist.get(article.topic) ?? 0) + 1);
      statusDist.set(article.status, (statusDist.get(article.status) ?? 0) + 1);
    }

    let recoveredSteps = 0;
    let failedSteps = 0;
    let totalRetryAttempts = 0;

    for (const run of runs) {
      const day = run.startedAt.toISOString().slice(0, 10);
      const bucket = byDay.get(day);
      if (bucket) {
        if (run.status === RunStatus.success) bucket.success += 1;
        else bucket.failed += 1;
      }

      const summary = parseJson<any>(run.summaryJson, {});
      const recovery = summary.recovery || {};
      recoveredSteps += Number(recovery.recoveredSteps || 0);
      failedSteps += Number(recovery.failedSteps || 0);
      totalRetryAttempts += Number(recovery.totalRetryAttempts || 0);
    }

    for (const log of logs) {
      levelDist.set(log.level, (levelDist.get(log.level) ?? 0) + 1);
    }

    reply.json({
      days,
      articlesByDay: [...byDay.entries()].map(([label, value]) => ({ label, value: value.articles })),
      runsByDay: [...byDay.entries()].map(([label, value]) => ({ label, success: value.success, failed: value.failed })),
      topicDistribution: [...topicDist.entries()].map(([label, value]) => ({ label, value })),
      statusDistribution: [...statusDist.entries()].map(([label, value]) => ({ label, value })),
      logLevelDistribution: [...levelDist.entries()].map(([label, value]) => ({ label, value })),
      recovery: {
        recoveredSteps,
        failedSteps,
        totalRetryAttempts,
      },
    });
  });

  router.get("/system/recovery", async (request, reply) => {
    const days = Math.max(1, Math.min(Number(request.query.days ?? 14), 90));
    const cutoff = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000);
    const runs = await prisma.pipelineRun.findMany({ where: { startedAt: { gte: cutoff } }, select: { summaryJson: true } });

    let recoveredSteps = 0;
    let failedSteps = 0;
    let totalRetryAttempts = 0;
    const byStep = new Map<string, { recoveredCount: number; failedCount: number; retryAttempts: number }>();

    for (const run of runs) {
      const summary = parseJson<any>(run.summaryJson, {});
      const recovery = summary.recovery || {};
      recoveredSteps += Number(recovery.recoveredSteps || 0);
      failedSteps += Number(recovery.failedSteps || 0);
      totalRetryAttempts += Number(recovery.totalRetryAttempts || 0);

      const events = Array.isArray(recovery.events) ? recovery.events : [];
      for (const event of events) {
        const step = String(event.step || "unknown");
        const item = byStep.get(step) ?? { recoveredCount: 0, failedCount: 0, retryAttempts: 0 };
        const attempts = Number(event.attempts || 1);
        item.retryAttempts += Math.max(0, attempts - 1);
        if (event.status === "recovered") item.recoveredCount += 1;
        if (event.status === "failed") item.failedCount += 1;
        byStep.set(step, item);
      }
    }

    reply.json({
      days,
      recoveredSteps,
      failedSteps,
      totalRetryAttempts,
      byStep: [...byStep.entries()].map(([step, values]) => ({ step, ...values })),
    });
  });

  return router;
}
