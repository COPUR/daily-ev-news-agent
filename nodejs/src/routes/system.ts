import { Router } from "express";
import mongoose from "mongoose";
import { type SortOrder } from "../domain/persistence.js";
import { AiHarnessRunModel, ArticleModel, PipelineLogModel, PipelineRunModel } from "../infrastructure/mongodb/models.js";

function parseSortDir(value: unknown): SortOrder {
  return String(value ?? "").trim().toLowerCase() === "asc" ? "asc" : "desc";
}

function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim();
  return raw && allowed.has(raw) ? raw : fallback;
}

function countMap(rows: Array<{ _id: string; count: number }>): Map<string, number> {
  return new Map(rows.map((row) => [String(row._id), Number(row.count)]));
}

export function createSystemRouter() {
  const router = Router();

  router.get("/system/logs/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 200), 2000));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const sortBy = parseSortBy(request.query.sortBy, new Set(["ts", "level", "step", "sourceId"]), "ts");
    const sortDir = parseSortDir(request.query.sortDir);
    const filter: Record<string, unknown> = {};
    if (request.query.runId) filter.runId = String(request.query.runId);
    if (request.query.level) filter.level = String(request.query.level);
    if (request.query.step) filter.step = String(request.query.step);
    if (request.query.sourceId && mongoose.isValidObjectId(request.query.sourceId)) filter.sourceId = String(request.query.sourceId);
    const direction = sortDir === "asc" ? 1 : -1;
    const sort: Record<string, 1 | -1> = sortBy === "ts" ? { ts: direction, _id: -1 } : { [sortBy]: direction, ts: -1 };
    const [rows, total] = await Promise.all([
      PipelineLogModel.find(filter).sort(sort).skip(offset).limit(limit).lean(),
      PipelineLogModel.countDocuments(filter),
    ]);
    reply.json({ items: rows, total, limit, offset, sortBy, sortDir, hasMore: offset + rows.length < total });
  });

  router.get("/system/logs/recent", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 200), 2000));
    const filter: Record<string, unknown> = {};
    if (request.query.runId) filter.runId = String(request.query.runId);
    if (request.query.level) filter.level = String(request.query.level);
    if (request.query.step) filter.step = String(request.query.step);
    const sourceId = String(request.query.sourceId || "");
    if (mongoose.isValidObjectId(sourceId)) filter.sourceId = sourceId;
    reply.json(await PipelineLogModel.find(filter).sort({ ts: -1 }).limit(limit).lean());
  });

  router.get("/system/metrics", async (request, reply) => {
    const days = Math.max(1, Math.min(Number(request.query.days ?? 14), 90));
    const cutoff = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000);
    const [articleFacets, runFacets, logLevels, harnessFacets] = await Promise.all([
      ArticleModel.aggregate<any>([
        { $match: { createdAt: { $gte: cutoff } } },
        { $facet: {
          byDay: [{ $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "UTC" } }, count: { $sum: 1 } } }],
          topics: [{ $group: { _id: "$topic", count: { $sum: 1 } } }],
          statuses: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
        } },
      ]),
      PipelineRunModel.aggregate<any>([
        { $match: { startedAt: { $gte: cutoff } } },
        { $facet: {
          byDay: [{ $group: { _id: { day: { $dateToString: { format: "%Y-%m-%d", date: "$startedAt", timezone: "UTC" } }, status: "$status" }, count: { $sum: 1 } } }],
          recovery: [{ $group: { _id: null,
            recoveredSteps: { $sum: { $ifNull: ["$summary.recovery.recoveredSteps", 0] } },
            failedSteps: { $sum: { $ifNull: ["$summary.recovery.failedSteps", 0] } },
            totalRetryAttempts: { $sum: { $ifNull: ["$summary.recovery.totalRetryAttempts", 0] } },
          } }],
        } },
      ]),
      PipelineLogModel.aggregate<{ _id: string; count: number }>([
        { $match: { ts: { $gte: cutoff } } }, { $group: { _id: "$level", count: { $sum: 1 } } },
      ]),
      AiHarnessRunModel.aggregate<any>([
        { $match: { startedAt: { $gte: cutoff } } },
        { $facet: {
          statuses: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
          providers: [{ $group: { _id: { $ifNull: ["$provider", "unknown"] }, count: { $sum: 1 } } }],
          completed: [{ $match: { status: "completed", durationMs: { $ne: null } } }, { $group: { _id: null, average: { $avg: "$durationMs" } } }],
          total: [{ $count: "count" }],
        } },
      ]),
    ]);

    const article = articleFacets[0] ?? { byDay: [], topics: [], statuses: [] };
    const runs = runFacets[0] ?? { byDay: [], recovery: [] };
    const harness = harnessFacets[0] ?? { statuses: [], providers: [], completed: [], total: [] };
    const articleDays = countMap(article.byDay);
    const runDays = new Map<string, { success: number; partial: number; failed: number }>();
    for (const row of runs.byDay as Array<{ _id: { day: string; status: string }; count: number }>) {
      const bucket = runDays.get(row._id.day) ?? { success: 0, partial: 0, failed: 0 };
      if (row._id.status === "success") bucket.success += row.count;
      else if (row._id.status === "partial") bucket.partial += row.count;
      else bucket.failed += row.count;
      runDays.set(row._id.day, bucket);
    }
    const labels = Array.from({ length: days }, (_, index) => new Date(cutoff.getTime() + index * 86_400_000).toISOString().slice(0, 10));
    const harnessStatuses = countMap(harness.statuses);
    const recovery = runs.recovery[0] ?? { recoveredSteps: 0, failedSteps: 0, totalRetryAttempts: 0 };
    reply.json({
      days,
      articlesByDay: labels.map((label) => ({ label, value: articleDays.get(label) ?? 0 })),
      runsByDay: labels.map((label) => ({ label, ...(runDays.get(label) ?? { success: 0, partial: 0, failed: 0 }) })),
      topicDistribution: article.topics.map((row: any) => ({ label: row._id, value: row.count })),
      statusDistribution: article.statuses.map((row: any) => ({ label: row._id, value: row.count })),
      logLevelDistribution: logLevels.map((row) => ({ label: row._id, value: row.count })),
      recovery,
      editorialHarness: {
        totalRuns: Number(harness.total[0]?.count || 0), completedRuns: harnessStatuses.get("completed") ?? 0,
        failedRuns: harnessStatuses.get("failed") ?? 0, blockedRuns: harnessStatuses.get("blocked") ?? 0,
        averageCompletedDurationMs: harness.completed[0]?.average == null ? null : Math.round(harness.completed[0].average),
        statusDistribution: harness.statuses.map((row: any) => ({ label: row._id, value: row.count })),
        providerDistribution: harness.providers.map((row: any) => ({ label: row._id, value: row.count })),
      },
    });
  });

  router.get("/system/recovery", async (request, reply) => {
    const days = Math.max(1, Math.min(Number(request.query.days ?? 14), 90));
    const cutoff = new Date(Date.now() - (days - 1) * 86_400_000);
    const runs = await PipelineRunModel.find({ startedAt: { $gte: cutoff } }).select({ _id: 0, "summary.recovery": 1 }).lean() as Array<Record<string, any>>;
    let recoveredSteps = 0; let failedSteps = 0; let totalRetryAttempts = 0;
    const byStep = new Map<string, { recoveredCount: number; failedCount: number; retryAttempts: number }>();
    for (const run of runs) {
      const recovery = run.summary?.recovery ?? {};
      recoveredSteps += Number(recovery.recoveredSteps || 0); failedSteps += Number(recovery.failedSteps || 0);
      totalRetryAttempts += Number(recovery.totalRetryAttempts || 0);
      for (const event of Array.isArray(recovery.events) ? recovery.events : []) {
        const step = String(event.step || "unknown");
        const item = byStep.get(step) ?? { recoveredCount: 0, failedCount: 0, retryAttempts: 0 };
        item.retryAttempts += Math.max(0, Number(event.attempts || 1) - 1);
        if (event.status === "recovered") item.recoveredCount += 1;
        if (event.status === "failed") item.failedCount += 1;
        byStep.set(step, item);
      }
    }
    reply.json({ days, recoveredSteps, failedSteps, totalRetryAttempts,
      byStep: [...byStep.entries()].map(([step, values]) => ({ step, ...values })) });
  });

  return router;
}
