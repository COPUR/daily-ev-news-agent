import type { SortOrder } from "../../domain/persistence.js";

export interface PipelineRunsPageQuery {
  limit: number;
  offset: number;
  sortBy: string;
  sortDir: SortOrder;
}

export interface PipelineRunLogsPageQuery {
  runId: string;
  level?: string;
  limit: number;
  offset: number;
  sortDir: SortOrder;
}

export interface PipelineRunsQueryPort {
  listRunsPage(query: PipelineRunsPageQuery): Promise<{ rows: Array<Record<string, any>>; total: number }>;
  findRunById(runId: string): Promise<Record<string, any> | null>;
  loadTraceInputs(runId: string): Promise<{
    run: Record<string, any> | null;
    logs: Array<Record<string, any>>;
    aiRuns: Array<Record<string, any>>;
  }>;
  findDailyPostById(postId: string): Promise<Record<string, any> | null>;
  findArticlesByIds(articleIds: string[]): Promise<Array<Record<string, any>>>;
  listRunLogsPage(query: PipelineRunLogsPageQuery): Promise<{ rows: Array<Record<string, any>>; total: number }>;
}
