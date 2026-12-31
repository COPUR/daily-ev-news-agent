import type { SortOrder } from "../../domain/persistence.js";

export interface SystemLogsPageQuery {
  limit: number;
  offset: number;
  sortBy: string;
  sortDir: SortOrder;
  runId?: string;
  level?: string;
  step?: string;
  sourceId?: string;
}

export interface SystemRecentLogsQuery {
  limit: number;
  runId?: string;
  level?: string;
  step?: string;
  sourceId?: string;
}

export interface SystemMetricsAggregateResult {
  articleFacet: {
    byDay: Array<{ _id: string; count: number }>;
    topics: Array<{ _id: unknown; count: number }>;
    statuses: Array<{ _id: unknown; count: number }>;
  };
  runFacet: {
    byDay: Array<{ _id: { day: string; status: string }; count: number }>;
    recovery: Array<{ recoveredSteps: number; failedSteps: number; totalRetryAttempts: number }>;
  };
  logLevels: Array<{ _id: string; count: number }>;
  harnessFacet: {
    statuses: Array<{ _id: string; count: number }>;
    providers: Array<{ _id: string; count: number }>;
    completed: Array<{ average: number | null }>;
    total: Array<{ count: number }>;
  };
}

export interface SystemObservabilityQueryPort {
  listLogsPage(query: SystemLogsPageQuery): Promise<{ items: Array<Record<string, any>>; total: number }>;
  listRecentLogs(query: SystemRecentLogsQuery): Promise<Array<Record<string, any>>>;
  aggregateMetrics(cutoff: Date): Promise<SystemMetricsAggregateResult>;
  listRecoveryRuns(cutoff: Date): Promise<Array<Record<string, any>>>;
}
