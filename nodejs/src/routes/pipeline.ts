import crypto from "node:crypto";
import { Router } from "express";
import { RunStatus, RunTrigger, type Prisma } from "@prisma/client";
import { prisma } from "../db/client.js";
import { runPipeline } from "../services/pipeline.js";
import { newsletterService } from "../services/newsletter/index.js";
import { parseJson, sendError, stringifyJson } from "./http.js";

function parseSortDir(value: unknown): Prisma.SortOrder {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "asc" ? "asc" : "desc";
}

function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim();
  return raw && allowed.has(raw) ? raw : fallback;
}

export function createPipelineRouter() {
  const router = Router();

  router.post("/pipeline/run", async (request, reply) => {
    const body = (request.body ?? {}) as { forcePost?: boolean; outputLanguage?: "en" | "tr" };
    const outcome = await runPipeline({
      trigger: RunTrigger.api,
      // Manual/API-triggered runs should execute immediately and not be gated by polling cadence.
      respectPolling: false,
      forcePost: Boolean(body.forcePost),
      outputLanguage: body.outputLanguage,
    });
    reply.json(outcome);
  });

  router.post("/pipeline/run/async", async (request, reply) => {
    const body = (request.body ?? {}) as { forcePost?: boolean; outputLanguage?: "en" | "tr" };
    const runId = crypto.randomUUID();
    runPipeline({
      trigger: RunTrigger.api,
      // Manual/API-triggered runs should execute immediately and not be gated by polling cadence.
      respectPolling: false,
      forcePost: Boolean(body.forcePost),
      outputLanguage: body.outputLanguage,
      runId,
    }).catch(() => null);

    reply.json({
      runId,
      status: "running",
      itemsIngested: 0,
      itemsNormalized: 0,
      duplicatesCount: 0,
      selectedCount: 0,
      errorsCount: 0,
      generatedPostId: null,
    });
  });

  router.get("/pipeline/runs/page", async (request, reply) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 200));
    const offset = Math.max(0, Number(request.query.offset ?? 0));
    const sortBy = parseSortBy(request.query.sortBy, new Set(["startedAt", "finishedAt", "status", "id"]), "startedAt");
    const sortDir = parseSortDir(request.query.sortDir);

    const orderBy: Prisma.PipelineRunOrderByWithRelationInput[] = [];
    if (sortBy === "finishedAt") {
      orderBy.push({ finishedAt: sortDir }, { startedAt: "desc" });
    } else if (sortBy === "status") {
      orderBy.push({ status: sortDir }, { startedAt: "desc" });
    } else if (sortBy === "id") {
      orderBy.push({ id: sortDir });
    } else {
      orderBy.push({ startedAt: sortDir });
    }

    const [rows, total] = await Promise.all([
      prisma.pipelineRun.findMany({ orderBy, take: limit, skip: offset }),
      prisma.pipelineRun.count(),
    ]);

    reply.json({
      items: rows.map((item) => ({ ...item, summaryJson: parseJson(item.summaryJson, {}) })),
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
    });
  });

  router.get("/pipeline/runs/:runId", async (request, reply) => {
    const run = await prisma.pipelineRun.findUnique({ where: { id: request.params.runId } });
    if (!run) return reply.status(404).json({ detail: "Pipeline run not found" });
    reply.json({ ...run, summaryJson: parseJson(run.summaryJson, {}) });
  });

  router.get("/pipeline/runs/:runId/output", async (request, reply) => {
    const run = await prisma.pipelineRun.findUnique({ where: { id: request.params.runId } });
    if (!run) return reply.status(404).json({ detail: "Pipeline run not found" });

    const summary = parseJson<any>(run.summaryJson, {});
    const generatedPostId = Number(summary.generatedPostId ?? summary.generated_post_id ?? 0);

    let post: any = null;
    let selectedArticles: any[] = [];
    let newsletter: { documentId: string; collectionId: string } | null = null;

    if (generatedPostId) {
      const dailyPost = await prisma.dailyPost.findUnique({ where: { id: generatedPostId } });
      if (dailyPost) {
        const items = await prisma.dailyPostItem.findMany({
          where: { postId: dailyPost.id },
          orderBy: { position: "asc" },
        });

        const articles = await Promise.all(
          items.map(async (item) => prisma.article.findUnique({ where: { id: item.articleId } })),
        );
        selectedArticles = articles
          .filter(Boolean)
          .map((article) => ({
            id: article!.id,
            title: article!.title,
            url: article!.url,
            summary: article!.summary || "",
            topic: article!.topic,
            language: article!.language,
            publishedAt: article!.publishedAt,
          }));

        post = {
          ...dailyPost,
          metadataJson: parseJson(dailyPost.metadataJson, {}),
          items,
        };

        const doc = await newsletterService().findDocumentByDailyPostId(dailyPost.id);
        if (doc) {
          const collections = doc.newsletter?.news_collections || [];
          const firstCollectionId = collections[0]?.collection_id || `collection-${doc.post_date}`;
          newsletter = { documentId: doc.id, collectionId: firstCollectionId };
        }
      }
    }

    reply.json({
      run: { ...run, summaryJson: summary },
      post,
      selectedArticles,
      newsletter,
    });
  });

  router.post("/pipeline/runs/:runId/recover", async (request, reply) => {
    try {
      const failedRun = await prisma.pipelineRun.findUnique({ where: { id: request.params.runId } });
      if (!failedRun) {
        return reply.status(400).json({
          detail: `Pipeline run not found for recovery: ${request.params.runId}`,
          code: "pipeline_run_not_found",
        });
      }
      if (failedRun.status !== RunStatus.failed) {
        return reply.status(409).json({
          detail: `Only failed runs can be recovered (run ${failedRun.id} is ${failedRun.status}).`,
          code: "pipeline_run_not_failed",
        });
      }

      const body = (request.body ?? {}) as { forcePost?: boolean; outputLanguage?: "en" | "tr" };
      const recoveredAt = new Date().toISOString();
      const recoveryReason = "manual_recover_endpoint";
      const outcome = await runPipeline({
        trigger: RunTrigger.api,
        // Recovery should re-run now, regardless of source polling intervals.
        respectPolling: false,
        forcePost: Boolean(body.forcePost),
        outputLanguage: body.outputLanguage,
        runId: crypto.randomUUID(),
      });

      const summary = parseJson<Record<string, unknown>>(failedRun.summaryJson, {});
      const existingRecovery =
        summary.recovery && typeof summary.recovery === "object" && !Array.isArray(summary.recovery)
          ? (summary.recovery as Record<string, unknown>)
          : {};

      await prisma.pipelineRun.update({
        where: { id: failedRun.id },
        data: {
          summaryJson: stringifyJson({
            ...summary,
            recovery: {
              ...existingRecovery,
              recoveredByRunId: outcome.runId,
              recoveredAt,
              recoveryReason,
            },
          }),
        },
      });

      await prisma.pipelineLog.create({
        data: {
          runId: failedRun.id,
          level: "info",
          step: "run",
          message: "Run recovered via /pipeline/runs/:runId/recover endpoint.",
          payloadJson: stringifyJson({
            recoveryReason,
            recoveredAt,
            recoveredByRunId: outcome.runId,
          }),
        },
      });

      return reply.json({
        recoveredFromRunId: failedRun.id,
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
    const where: Prisma.PipelineLogWhereInput = { runId: request.params.runId };
    if (request.query.level) where.level = String(request.query.level);
    const sortDir = parseSortDir(request.query.sortDir ?? "asc");

    const [rows, total] = await Promise.all([
      prisma.pipelineLog.findMany({ where, orderBy: { ts: sortDir }, take: limit, skip: offset }),
      prisma.pipelineLog.count({ where }),
    ]);

    reply.json({
      items: rows.map((row) => ({ ...row, payloadJson: parseJson(row.payloadJson, null) })),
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
