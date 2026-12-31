import http from "node:http";
import type {
  EditorialHarnessLeasePort,
  EditorialHarnessWorkArticle,
  EditorialHarnessWorkItem,
  EditorialHarnessWorkQueuePort,
} from "../../services/editorialHarness/ports.js";
import type { EditorialHarnessWorkerHealthSnapshot } from "../../services/editorialHarness/worker.js";
import { AiHarnessRunModel, ArticleModel, PipelineRunModel } from "../mongodb/models.js";
import { runWithRuntimeLease } from "../../services/runtimeLease.js";

export class MongooseEditorialHarnessWorkQueue implements EditorialHarnessWorkQueuePort {
  async listPendingObservations(limit: number): Promise<EditorialHarnessWorkItem[]> {
    const boundedLimit = Math.max(1, Math.min(Math.floor(limit), 7));
    const recentRuns = await PipelineRunModel.find({ status: "completed" })
      .sort({ finishedAt: -1 })
      .limit(boundedLimit * 5)
      .lean();
    if (!recentRuns.length) return [];

    const candidateRunIds = recentRuns
      .map((row) => String((row as { id?: unknown; _id?: unknown }).id ?? (row as { _id?: unknown })._id ?? "").trim())
      .filter(Boolean);
    if (!candidateRunIds.length) return [];

    const existingRuns = await AiHarnessRunModel.find({ pipelineRunId: { $in: candidateRunIds } })
      .select({ pipelineRunId: 1 })
      .lean();
    const observedSet = new Set(
      existingRuns
        .map((row) => String((row as { pipelineRunId?: unknown }).pipelineRunId ?? "").trim())
        .filter(Boolean),
    );

    const pendingRunIds = candidateRunIds.filter((id) => !observedSet.has(id)).slice(0, boundedLimit);
    if (!pendingRunIds.length) return [];

    const recentArticles = await ArticleModel.find({ status: { $in: ["ranked", "enriched", "selected"] } })
      .sort({ publishedAt: -1, createdAt: -1 })
      .limit(7)
      .lean();

    const mappedArticles: EditorialHarnessWorkArticle[] = recentArticles.map((row) => {
      const record = row as Record<string, unknown>;
      return {
        articleId: String(record._id ?? record.id ?? ""),
        title: String(record.title ?? ""),
        summary: typeof record.summary === "string" ? record.summary : null,
        fallbackText: typeof record.fullText === "string" ? record.fullText : null,
        url: String(record.canonicalUrl ?? record.url ?? ""),
        topic: String(record.topic ?? "EV"),
        language: String(record.language ?? "en"),
      };
    }).filter((article) => Boolean(article.articleId && article.title && article.url));

    if (!mappedArticles.length) return [];
    return pendingRunIds.map((pipelineRunId) => ({
      pipelineRunId,
      articles: mappedArticles,
    }));
  }
}

export class RuntimeLeaseEditorialHarnessAdapter implements EditorialHarnessLeasePort {
  async runWithLease<T>(input: {
    leaseName: string;
    ttlMs: number;
    ownerId: string;
    task: () => Promise<T>;
  }) {
    const result = await runWithRuntimeLease({
      leaseName: input.leaseName,
      ttlMs: input.ttlMs,
      ownerId: input.ownerId,
      enabled: true,
      task: input.task,
    });
    return {
      acquired: result.acquired,
      reason: result.reason,
      result: result.result,
    };
  }
}

export type WorkerHealthServerHandle = {
  host: string;
  port: number;
  close: () => Promise<void>;
};

export async function startWorkerHealthServer(input: {
  host: string;
  port: number;
  getHealth: () => EditorialHarnessWorkerHealthSnapshot;
}): Promise<WorkerHealthServerHandle> {
  const server = http.createServer((req, res) => {
    const pathName = (req.url || "/").split("?")[0];
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");

    const snapshot = input.getHealth();
    if (pathName === "/health") {
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true, ...snapshot }));
      return;
    }
    if (pathName === "/ready") {
      res.statusCode = snapshot.ready ? 200 : 503;
      res.end(JSON.stringify({ ok: snapshot.ready, ...snapshot }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: "not_found" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(input.port, input.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const resolvedPort = typeof address === "object" && address ? address.port : input.port;
  return {
    host: input.host,
    port: resolvedPort,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
