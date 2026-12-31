import type { SortOrder } from "../../domain/persistence.js";
import { redactHttpResponseEvidence } from "../../infrastructure/http/responseRedaction.js";
import { newsletterService } from "../newsletter/index.js";
import { buildPipelineTrace, resolveWallClockDurationMs } from "../pipelineTrace.js";
import type { PipelineRunsQueryPort } from "./ports.js";

function parseSortDir(value: unknown): SortOrder {
  return String(value ?? "").trim().toLowerCase() === "asc" ? "asc" : "desc";
}

function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim();
  return raw && allowed.has(raw) ? raw : fallback;
}

export class PipelineRunsQueryService {
  constructor(private readonly queryPort: PipelineRunsQueryPort) {}

  async listRunsPage(input: {
    limit?: unknown;
    offset?: unknown;
    sortBy?: unknown;
    sortDir?: unknown;
  }) {
    const limit = Math.max(1, Math.min(Number(input.limit ?? 50), 200));
    const offset = Math.max(0, Number(input.offset ?? 0));
    const sortBy = parseSortBy(input.sortBy, new Set(["startedAt", "finishedAt", "status", "id"]), "startedAt");
    const sortDir = parseSortDir(input.sortDir);

    const { rows, total } = await this.queryPort.listRunsPage({ limit, offset, sortBy, sortDir });
    const items = rows.map((row) => ({
      ...row,
      id: String(row?.id ?? row?._id ?? ""),
      durationMs: resolveWallClockDurationMs(row),
    }));

    return {
      items,
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + items.length < total,
    };
  }

  async getRunById(runId: string) {
    const run = await this.queryPort.findRunById(runId);
    if (!run) return null;
    return {
      ...run,
      id: String(run?.id ?? run?._id ?? ""),
      durationMs: resolveWallClockDurationMs(run),
    };
  }

  async getRunTrace(rawRunId: string) {
    const runId = String(rawRunId || "").slice(0, 120);
    const { run, logs, aiRuns } = await this.queryPort.loadTraceInputs(runId);
    if (!run) return null;
    return buildPipelineTrace({ run, logs, aiRuns }, { redact: redactHttpResponseEvidence });
  }

  async getRunOutput(runId: string) {
    const run = await this.queryPort.findRunById(runId);
    if (!run) return null;

    const summary = run.summary && typeof run.summary === "object" ? run.summary as Record<string, any> : {};
    const generatedPostId = String(summary.generatedPostId ?? summary.generated_post_id ?? "");

    let post: any = null;
    let selectedArticles: any[] = [];
    let newsletter: { documentId: string; collectionId: string } | null = null;

    if (generatedPostId) {
      const dailyPost = await this.queryPort.findDailyPostById(generatedPostId);
      if (dailyPost) {
        const items = [...(Array.isArray(dailyPost.items) ? dailyPost.items : [])]
          .sort((left, right) => left.position - right.position);
        const articleRows = await this.queryPort.findArticlesByIds(items.map((item) => String(item.articleId)));
        const byId = new Map(articleRows.map((article) => [String(article._id), article]));
        selectedArticles = items
          .map((item) => byId.get(String(item.articleId)))
          .filter((article): article is Record<string, any> => Boolean(article))
          .map((article) => ({
            id: String(article._id),
            title: article.title,
            url: article.url,
            summary: article.summary || "",
            topic: article.topic,
            language: article.language,
            publishedAt: article.publishedAt,
          }));

        post = { ...dailyPost, items };

        const doc = await newsletterService().findDocumentByDailyPostId(String(dailyPost._id));
        if (doc) {
          const collections = doc.newsletter?.news_collections || [];
          const firstCollectionId = collections[0]?.collection_id || `collection-${doc.post_date}`;
          newsletter = { documentId: doc.id, collectionId: firstCollectionId };
        }
      }
    }

    return {
      run: { ...run, durationMs: resolveWallClockDurationMs(run), summary },
      post,
      selectedArticles,
      newsletter,
    };
  }

  async listRunLogsPage(input: {
    runId: string;
    level?: unknown;
    limit?: unknown;
    offset?: unknown;
    sortDir?: unknown;
  }) {
    const limit = Math.max(1, Math.min(Number(input.limit ?? 200), 2000));
    const offset = Math.max(0, Number(input.offset ?? 0));
    const level = input.level ? String(input.level) : undefined;
    const sortDir = parseSortDir(input.sortDir ?? "asc");

    const { rows, total } = await this.queryPort.listRunLogsPage({
      runId: input.runId,
      level,
      limit,
      offset,
      sortDir,
    });

    return {
      items: rows,
      total,
      limit,
      offset,
      sortBy: "ts",
      sortDir,
      hasMore: offset + rows.length < total,
    };
  }
}
