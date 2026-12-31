import type { SortOrder } from "../../domain/persistence.js";
import type { SystemObservabilityQueryPort } from "./ports.js";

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

function optionalQueryString(value: unknown): string | undefined {
  const normalized = String(value ?? "").trim();
  return normalized ? normalized : undefined;
}

export class SystemObservabilityService {
  constructor(private readonly repository: SystemObservabilityQueryPort) {}

  async listLogsPage(input: {
    limit?: unknown;
    offset?: unknown;
    sortBy?: unknown;
    sortDir?: unknown;
    runId?: unknown;
    level?: unknown;
    step?: unknown;
    sourceId?: unknown;
  }) {
    const limit = Math.max(1, Math.min(Number(input.limit ?? 200), 2000));
    const offset = Math.max(0, Number(input.offset ?? 0));
    const sortBy = parseSortBy(input.sortBy, new Set(["ts", "level", "step", "sourceId"]), "ts");
    const sortDir = parseSortDir(input.sortDir);
    const { items, total } = await this.repository.listLogsPage({
      limit,
      offset,
      sortBy,
      sortDir,
      runId: optionalQueryString(input.runId),
      level: optionalQueryString(input.level),
      step: optionalQueryString(input.step),
      sourceId: optionalQueryString(input.sourceId),
    });
    return { items, total, limit, offset, sortBy, sortDir, hasMore: offset + items.length < total };
  }

  async listRecentLogs(input: {
    limit?: unknown;
    runId?: unknown;
    level?: unknown;
    step?: unknown;
    sourceId?: unknown;
  }) {
    const limit = Math.max(1, Math.min(Number(input.limit ?? 200), 2000));
    return this.repository.listRecentLogs({
      limit,
      runId: optionalQueryString(input.runId),
      level: optionalQueryString(input.level),
      step: optionalQueryString(input.step),
      sourceId: optionalQueryString(input.sourceId),
    });
  }

  async getMetrics(daysInput?: unknown) {
    const days = Math.max(1, Math.min(Number(daysInput ?? 14), 90));
    const cutoff = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000);
    const { articleFacet: article, runFacet: runs, logLevels, harnessFacet: harness } =
      await this.repository.aggregateMetrics(cutoff);

    const articleDays = countMap(article.byDay);
    const runDays = new Map<string, { success: number; partial: number; failed: number }>();
    for (const row of runs.byDay) {
      const bucket = runDays.get(row._id.day) ?? { success: 0, partial: 0, failed: 0 };
      if (row._id.status === "success") bucket.success += row.count;
      else if (row._id.status === "partial") bucket.partial += row.count;
      else bucket.failed += row.count;
      runDays.set(row._id.day, bucket);
    }
    const labels = Array.from({ length: days }, (_, index) =>
      new Date(cutoff.getTime() + index * 86_400_000).toISOString().slice(0, 10));
    const harnessStatuses = countMap(harness.statuses);
    const recovery = runs.recovery[0] ?? { recoveredSteps: 0, failedSteps: 0, totalRetryAttempts: 0 };
    return {
      days,
      articlesByDay: labels.map((label) => ({ label, value: articleDays.get(label) ?? 0 })),
      runsByDay: labels.map((label) => ({ label, ...(runDays.get(label) ?? { success: 0, partial: 0, failed: 0 }) })),
      topicDistribution: article.topics.map((row) => ({ label: row._id, value: row.count })),
      statusDistribution: article.statuses.map((row) => ({ label: row._id, value: row.count })),
      logLevelDistribution: logLevels.map((row) => ({ label: row._id, value: row.count })),
      recovery,
      editorialHarness: {
        totalRuns: Number(harness.total[0]?.count || 0),
        completedRuns: harnessStatuses.get("completed") ?? 0,
        failedRuns: harnessStatuses.get("failed") ?? 0,
        blockedRuns: harnessStatuses.get("blocked") ?? 0,
        averageCompletedDurationMs: harness.completed[0]?.average == null ? null : Math.round(harness.completed[0].average),
        statusDistribution: harness.statuses.map((row) => ({ label: row._id, value: row.count })),
        providerDistribution: harness.providers.map((row) => ({ label: row._id, value: row.count })),
      },
    };
  }

  async getRecoverySummary(daysInput?: unknown) {
    const days = Math.max(1, Math.min(Number(daysInput ?? 14), 90));
    const cutoff = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000);
    const runs = await this.repository.listRecoveryRuns(cutoff);
    let recoveredSteps = 0;
    let failedSteps = 0;
    let totalRetryAttempts = 0;
    const byStep = new Map<string, { recoveredCount: number; failedCount: number; retryAttempts: number }>();
    for (const run of runs) {
      const recovery = run.summary?.recovery ?? {};
      recoveredSteps += Number(recovery.recoveredSteps || 0);
      failedSteps += Number(recovery.failedSteps || 0);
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
    return {
      days,
      recoveredSteps,
      failedSteps,
      totalRetryAttempts,
      byStep: [...byStep.entries()].map(([step, values]) => ({ step, ...values })),
    };
  }
}
