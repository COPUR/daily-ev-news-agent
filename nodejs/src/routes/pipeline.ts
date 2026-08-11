import crypto from "node:crypto";
import { Router, type Response } from "express";
import { RunStatus, RunTrigger, type SortOrder } from "../domain/persistence.js";
import { AiHarnessRunModel, ArticleModel, DailyPostModel, PipelineLogModel, PipelineRunModel } from "../infrastructure/mongodb/models.js";
import { inspectPipelinePreflight } from "../infrastructure/pipeline/pipelinePreflightAdapter.js";
import { runPipeline, startPipelineRunAsync, type RunPipelineOptions } from "../services/pipeline.js";
import type { PipelinePreflightResult } from "../services/pipelinePreflight.js";
import { buildPipelineTrace } from "../services/pipelineTrace.js";
import { redactHttpResponseEvidence } from "../infrastructure/http/responseRedaction.js";
import { newsletterService } from "../services/newsletter/index.js";
import { httpError, sendError } from "./http.js";

function parseSortDir(value: unknown): SortOrder {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "asc" ? "asc" : "desc";
}

function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim();
  return raw && allowed.has(raw) ? raw : fallback;
}

export interface PipelineRouterDependencies {
  inspectPreflight?: () => Promise<PipelinePreflightResult>;
  runPipeline?: (options?: RunPipelineOptions) => ReturnType<typeof runPipeline>;
  startPipelineRunAsync?: (options?: RunPipelineOptions) => ReturnType<typeof startPipelineRunAsync>;
}

export function createPipelineRouter(dependencies: PipelineRouterDependencies = {}) {
  const router = Router();
  const inspectPreflight = dependencies.inspectPreflight ?? inspectPipelinePreflight;
  const executePipeline = dependencies.runPipeline ?? runPipeline;
  const executePipelineAsync = dependencies.startPipelineRunAsync ?? startPipelineRunAsync;

  const requireReadyPreflight = async (reply: Response): Promise<PipelinePreflightResult | null> => {
    const preflight = await inspectPreflight();
    if (preflight.ready) return preflight;
    reply.status(503).json({
      detail: "Pipeline preflight blocked. Resolve required cross-check failures before starting a new run.",
      code: "pipeline_preflight_blocked",
      preflight,
    });
    return null;
  };

  router.get("/pipeline/preflight", async (_request, reply) => {
    try {
      reply.json(await inspectPreflight());
    } catch (error) {
      return sendError(reply, error);
    }
  });

  router.post("/pipeline/run", async (request, reply) => {
    let preflight: PipelinePreflightResult | null = null;
    try {
      preflight = await requireReadyPreflight(reply);
      if (!preflight) return;
      const body = (request.body ?? {}) as { forcePost?: boolean; outputLanguage?: "en" | "tr" };
      const outcome = await executePipeline({
        trigger: RunTrigger.api,
        // Manual/API-triggered runs should execute immediately and not be gated by polling cadence.
        respectPolling: false,
        forcePost: Boolean(body.forcePost),
        outputLanguage: body.outputLanguage,
      });
      reply.json({ ...outcome, preflight });
    } catch (error) {
      return reply.status(503).json({
        detail: `Pipeline dispatch failed: ${httpError(error).message}`,
        code: "pipeline_dispatch_failed",
        ...(preflight ? { preflight } : {}),
      });
    }
  });

  router.post("/pipeline/run/async", async (request, reply) => {
    let preflight: PipelinePreflightResult | null = null;
    try {
      preflight = await requireReadyPreflight(reply);
      if (!preflight) return;
      const body = (request.body ?? {}) as { forcePost?: boolean; outputLanguage?: "en" | "tr" };
      const outcome = await executePipelineAsync({
        trigger: RunTrigger.api,
        // Manual/API-triggered runs should execute immediately and not be gated by polling cadence.
        respectPolling: false,
        forcePost: Boolean(body.forcePost),
        outputLanguage: body.outputLanguage,
      });
      return reply.status(202).json({ ...outcome, generatedPostId: null, preflight });
    } catch (error) {
      return reply.status(503).json({
        detail: `Pipeline dispatch failed: ${httpError(error).message}`,
        code: "pipeline_dispatch_failed",
        ...(preflight ? { preflight } : {}),
      });
    }
  });

  router.get("/pipeline/runs/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 200));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const sortBy = parseSortBy(request.query.sortBy, new Set(["startedAt", "finishedAt", "status", "id"]), "startedAt");
    const sortDir = parseSortDir(request.query.sortDir);

    const sort: Record<string, 1 | -1> = {};
    const direction = sortDir === "asc" ? 1 : -1;
    if (sortBy === "finishedAt") {
      sort.finishedAt = direction; sort.startedAt = -1;
    } else if (sortBy === "status") {
      sort.status = direction; sort.startedAt = -1;
    } else if (sortBy === "id") {
      sort.id = direction;
    } else {
      sort.startedAt = direction;
    }

    const [rows, total] = await Promise.all([
      PipelineRunModel.find({}).sort(sort).skip(offset).limit(limit).lean(),
      PipelineRunModel.countDocuments(),
    ]);

    reply.json({
      items: rows,
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
    });
  });

  router.get("/pipeline/runs/:runId", async (request, reply) => {
    const run = await PipelineRunModel.findById(request.params.runId).lean();
    if (!run) return reply.status(404).json({ detail: "Pipeline run not found" });
    reply.json(run);
  });

  router.get("/pipeline/runs/:runId/trace", async (request, reply) => {
    const runId = String(request.params.runId || "").slice(0, 120);
    const [run, logs, aiRuns] = await Promise.all([
      PipelineRunModel.findById(runId).lean() as Promise<Record<string, any> | null>,
      PipelineLogModel.find({ runId }).sort({ ts: 1, _id: 1 }).limit(2_000).lean() as Promise<Array<Record<string, any>>>,
      AiHarnessRunModel.find({ pipelineRunId: runId }).sort({ startedAt: 1, _id: 1 })
        .select({ inputPreview: 0, outputPreview: 0, request: 0, response: 0 })
        .limit(200).lean() as Promise<Array<Record<string, any>>>,
    ]);
    if (!run) return reply.status(404).json({ detail: "Pipeline run not found" });
    return reply.json(buildPipelineTrace({ run, logs, aiRuns }, { redact: redactHttpResponseEvidence }));
  });

  router.get("/pipeline/runs/:runId/output", async (request, reply) => {
    const run = await PipelineRunModel.findById(request.params.runId).lean() as Record<string, any> | null;
    if (!run) return reply.status(404).json({ detail: "Pipeline run not found" });

    const summary = run.summary && typeof run.summary === "object" ? run.summary as Record<string, any> : {};
    const generatedPostId = String(summary.generatedPostId ?? summary.generated_post_id ?? "");

    let post: any = null;
    let selectedArticles: any[] = [];
    let newsletter: { documentId: string; collectionId: string } | null = null;

    if (generatedPostId) {
      const dailyPost = await DailyPostModel.findById(generatedPostId).lean() as Record<string, any> | null;
      if (dailyPost) {
        const items = [...(Array.isArray(dailyPost.items) ? dailyPost.items : [])].sort((left, right) => left.position - right.position);
        const articleRows = await ArticleModel.find({ _id: { $in: items.map((item) => String(item.articleId)) } }).lean() as Array<Record<string, any>>;
        const byId = new Map(articleRows.map((article) => [String(article._id), article]));
        selectedArticles = items
          .map((item) => byId.get(String(item.articleId)))
          .filter((article): article is Record<string, any> => Boolean(article))
          .map((article) => ({
            id: String(article._id), title: article.title, url: article.url, summary: article.summary || "",
            topic: article.topic, language: article.language, publishedAt: article.publishedAt,
          }));

        post = {
          ...dailyPost,
          items,
        };

        const doc = await newsletterService().findDocumentByDailyPostId(String(dailyPost._id));
        if (doc) {
          const collections = doc.newsletter?.news_collections || [];
          const firstCollectionId = collections[0]?.collection_id || `collection-${doc.post_date}`;
          newsletter = { documentId: doc.id, collectionId: firstCollectionId };
        }
      }
    }

    reply.json({
      run: { ...run, summary },
      post,
      selectedArticles,
      newsletter,
    });
  });

  router.post("/pipeline/runs/:runId/recover", async (request, reply) => {
    try {
      const failedRun = await PipelineRunModel.findById(request.params.runId).lean() as Record<string, any> | null;
      if (!failedRun) {
        return reply.status(400).json({
          detail: `Pipeline run not found for recovery: ${request.params.runId}`,
          code: "pipeline_run_not_found",
        });
      }
      if (failedRun.status !== RunStatus.failed) {
        return reply.status(409).json({
          detail: `Only failed runs can be recovered (run ${failedRun._id} is ${failedRun.status}).`,
          code: "pipeline_run_not_failed",
        });
      }

      const preflight = await requireReadyPreflight(reply);
      if (!preflight) return;

      const body = (request.body ?? {}) as { forcePost?: boolean; outputLanguage?: "en" | "tr" };
      const recoveredAt = new Date().toISOString();
      const recoveryReason = "manual_recover_endpoint";
      const outcome = await executePipeline({
        trigger: RunTrigger.api,
        // Recovery should re-run now, regardless of source polling intervals.
        respectPolling: false,
        forcePost: Boolean(body.forcePost),
        outputLanguage: body.outputLanguage,
        runId: crypto.randomUUID(),
      });

      const summary = failedRun.summary && typeof failedRun.summary === "object" ? failedRun.summary as Record<string, unknown> : {};
      const existingRecovery =
        summary.recovery && typeof summary.recovery === "object" && !Array.isArray(summary.recovery)
          ? (summary.recovery as Record<string, unknown>)
          : {};

      await PipelineRunModel.updateOne({ _id: failedRun._id, status: RunStatus.failed }, { $set: {
          summary: {
            ...summary,
            recovery: {
              ...existingRecovery,
              recoveredByRunId: outcome.runId,
              recoveredAt,
              recoveryReason,
            },
          },
        } });

      await PipelineLogModel.create({
          runId: failedRun._id,
          level: "info",
          step: "run",
          message: "Run recovered via /pipeline/runs/:runId/recover endpoint.",
          payload: {
            recoveryReason,
            recoveredAt,
            recoveredByRunId: outcome.runId,
          },
      });

      return reply.json({
        recoveredFromRunId: failedRun._id,
        recoveredAt,
        recoveryReason,
        run: outcome,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  router.get("/pipeline/runs/:runId/logs/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 200), 2000));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const filter: Record<string, unknown> = { runId: request.params.runId };
    if (request.query.level) filter.level = String(request.query.level);
    const sortDir = parseSortDir(request.query.sortDir ?? "asc");

    const [rows, total] = await Promise.all([
      PipelineLogModel.find(filter).sort({ ts: sortDir === "asc" ? 1 : -1 }).skip(offset).limit(limit).lean(),
      PipelineLogModel.countDocuments(filter),
    ]);

    reply.json({
      items: rows,
      total,
      limit,
      offset,
      sortBy: "ts",
      sortDir,
      hasMore: offset + rows.length < total,
    });
  });

  return router;
}
