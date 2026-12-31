import mongoose from "mongoose";
import type {
  SystemLogsPageQuery,
  SystemMetricsAggregateResult,
  SystemObservabilityQueryPort,
  SystemRecentLogsQuery,
} from "../../services/systemObservability/ports.js";
import { AiHarnessRunModel, ArticleModel, PipelineLogModel, PipelineRunModel } from "./models.js";

function buildLogFilter(query: { runId?: string; level?: string; step?: string; sourceId?: string }): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  if (query.runId) filter.runId = query.runId;
  if (query.level) filter.level = query.level;
  if (query.step) filter.step = query.step;
  if (query.sourceId && mongoose.isValidObjectId(query.sourceId)) filter.sourceId = query.sourceId;
  return filter;
}

export class MongoSystemObservabilityRepository implements SystemObservabilityQueryPort {
  async listLogsPage(query: SystemLogsPageQuery): Promise<{ items: Array<Record<string, any>>; total: number }> {
    const filter = buildLogFilter(query);
    const direction = query.sortDir === "asc" ? 1 : -1;
    const sort: Record<string, 1 | -1> = query.sortBy === "ts"
      ? { ts: direction, _id: -1 }
      : { [query.sortBy]: direction, ts: -1 };
    const [items, total] = await Promise.all([
      PipelineLogModel.find(filter).sort(sort).skip(query.offset).limit(query.limit).lean() as Promise<Array<Record<string, any>>>,
      PipelineLogModel.countDocuments(filter),
    ]);
    return { items, total };
  }

  async listRecentLogs(query: SystemRecentLogsQuery): Promise<Array<Record<string, any>>> {
    const filter = buildLogFilter(query);
    return PipelineLogModel.find(filter).sort({ ts: -1 }).limit(query.limit).lean() as Promise<Array<Record<string, any>>>;
  }

  async aggregateMetrics(cutoff: Date): Promise<SystemMetricsAggregateResult> {
    const [articleFacets, runFacets, logLevels, harnessFacets] = await Promise.all([
      ArticleModel.aggregate<any>([
        { $match: { createdAt: { $gte: cutoff } } },
        {
          $facet: {
            byDay: [{ $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "UTC" } }, count: { $sum: 1 } } }],
            topics: [{ $group: { _id: "$topic", count: { $sum: 1 } } }],
            statuses: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
          },
        },
      ]),
      PipelineRunModel.aggregate<any>([
        { $match: { startedAt: { $gte: cutoff } } },
        {
          $facet: {
            byDay: [{ $group: { _id: { day: { $dateToString: { format: "%Y-%m-%d", date: "$startedAt", timezone: "UTC" } }, status: "$status" }, count: { $sum: 1 } } }],
            recovery: [{
              $group: {
                _id: null,
                recoveredSteps: { $sum: { $ifNull: ["$summary.recovery.recoveredSteps", 0] } },
                failedSteps: { $sum: { $ifNull: ["$summary.recovery.failedSteps", 0] } },
                totalRetryAttempts: { $sum: { $ifNull: ["$summary.recovery.totalRetryAttempts", 0] } },
              },
            }],
          },
        },
      ]),
      PipelineLogModel.aggregate<{ _id: string; count: number }>([
        { $match: { ts: { $gte: cutoff } } },
        { $group: { _id: "$level", count: { $sum: 1 } } },
      ]),
      AiHarnessRunModel.aggregate<any>([
        { $match: { startedAt: { $gte: cutoff } } },
        {
          $facet: {
            statuses: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
            providers: [{ $group: { _id: { $ifNull: ["$provider", "unknown"] }, count: { $sum: 1 } } }],
            completed: [{ $match: { status: "completed", durationMs: { $ne: null } } }, { $group: { _id: null, average: { $avg: "$durationMs" } } }],
            total: [{ $count: "count" }],
          },
        },
      ]),
    ]);

    return {
      articleFacet: articleFacets[0] ?? { byDay: [], topics: [], statuses: [] },
      runFacet: runFacets[0] ?? { byDay: [], recovery: [] },
      logLevels,
      harnessFacet: harnessFacets[0] ?? { statuses: [], providers: [], completed: [], total: [] },
    };
  }

  async listRecoveryRuns(cutoff: Date): Promise<Array<Record<string, any>>> {
    return PipelineRunModel.find({ startedAt: { $gte: cutoff } })
      .select({ _id: 0, "summary.recovery": 1 })
      .lean() as Promise<Array<Record<string, any>>>;
  }
}
