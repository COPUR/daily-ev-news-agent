import type {
  PipelineRunLogsPageQuery,
  PipelineRunsPageQuery,
  PipelineRunsQueryPort,
} from "../../services/pipelineRuns/ports.js";
import {
  AiHarnessRunModel,
  ArticleModel,
  DailyPostModel,
  PipelineLogModel,
  PipelineRunModel,
} from "./models.js";

export class MongoPipelineRunsRepository implements PipelineRunsQueryPort {
  async listRunsPage(query: PipelineRunsPageQuery): Promise<{ rows: Array<Record<string, any>>; total: number }> {
    const sort: Record<string, 1 | -1> = {};
    const direction = query.sortDir === "asc" ? 1 : -1;
    if (query.sortBy === "finishedAt") {
      sort.finishedAt = direction;
      sort.startedAt = -1;
    } else if (query.sortBy === "status") {
      sort.status = direction;
      sort.startedAt = -1;
    } else if (query.sortBy === "id") {
      sort.id = direction;
    } else {
      sort.startedAt = direction;
    }

    const [rows, total] = await Promise.all([
      PipelineRunModel.find({}).sort(sort).skip(query.offset).limit(query.limit).lean() as Promise<Array<Record<string, any>>>,
      PipelineRunModel.countDocuments(),
    ]);
    return { rows, total };
  }

  async findRunById(runId: string): Promise<Record<string, any> | null> {
    return PipelineRunModel.findById(runId).lean() as Promise<Record<string, any> | null>;
  }

  async loadTraceInputs(runId: string): Promise<{
    run: Record<string, any> | null;
    logs: Array<Record<string, any>>;
    aiRuns: Array<Record<string, any>>;
  }> {
    const [run, logs, aiRuns] = await Promise.all([
      PipelineRunModel.findById(runId).lean() as Promise<Record<string, any> | null>,
      PipelineLogModel.find({ runId }).sort({ ts: 1, _id: 1 }).limit(2_000).lean() as Promise<Array<Record<string, any>>>,
      AiHarnessRunModel.find({ pipelineRunId: runId }).sort({ startedAt: 1, _id: 1 })
        .select({ inputPreview: 0, outputPreview: 0, request: 0, response: 0 })
        .limit(200)
        .lean() as Promise<Array<Record<string, any>>>,
    ]);
    return { run, logs, aiRuns };
  }

  async findDailyPostById(postId: string): Promise<Record<string, any> | null> {
    return DailyPostModel.findById(postId).lean() as Promise<Record<string, any> | null>;
  }

  async findArticlesByIds(articleIds: string[]): Promise<Array<Record<string, any>>> {
    return ArticleModel.find({ _id: { $in: articleIds } }).lean() as Promise<Array<Record<string, any>>>;
  }

  async listRunLogsPage(query: PipelineRunLogsPageQuery): Promise<{ rows: Array<Record<string, any>>; total: number }> {
    const filter: Record<string, unknown> = { runId: query.runId };
    if (query.level) filter.level = query.level;

    const [rows, total] = await Promise.all([
      PipelineLogModel.find(filter)
        .sort({ ts: query.sortDir === "asc" ? 1 : -1 })
        .skip(query.offset)
        .limit(query.limit)
        .lean() as Promise<Array<Record<string, any>>>,
      PipelineLogModel.countDocuments(filter),
    ]);
    return { rows, total };
  }
}
