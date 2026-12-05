import crypto from "node:crypto";
import { Router, type Request, type Response } from "express";
import { type SortOrder } from "../domain/persistence.js";
import { env } from "../config/env.js";
import { AiHarnessRunModel, ArticleModel, DailyPostModel, PipelineLogModel, PipelineRunModel } from "../infrastructure/mongodb/models.js";
import { inspectPipelinePreflight } from "../infrastructure/pipeline/pipelinePreflightAdapter.js";
import type { PipelinePreflightResult } from "../services/pipelinePreflight.js";
import { buildPipelineTrace, resolveWallClockDurationMs } from "../services/pipelineTrace.js";
import { redactHttpResponseEvidence } from "../infrastructure/http/responseRedaction.js";
import { newsletterService } from "../services/newsletter/index.js";
import { internalAuthBoundary } from "../services/internalAuthBoundary.js";
import {
  PipelineOperationError,
  PipelineOperationsService,
  pipelineOperationsService,
  type PipelineOperationCommandInput,
  type PipelineOperationPreviewInput,
} from "../services/pipelineOperations/index.js";
import {
  PIPELINE_OPERATION_SCOPE,
  type PipelineOperation,
  type PipelineOperator,
} from "../services/pipelineOperations/types.js";
import { createApiError, sendError } from "./http.js";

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
  pipelineOperations?: Pick<PipelineOperationsService, "preview" | "prepareMutation" | "accept" | "status">;
  authorizePipelineOperator?: (request: Request) => Promise<PipelineOperator>;
}

function requestBody(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PipelineOperationError("pipeline_input_invalid", "Request body must be a JSON object.");
  }
  return raw as Record<string, unknown>;
}

function rejectUnknownFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedFields = new Set(allowed);
  const unsupported = Object.keys(body).filter((key) => !allowedFields.has(key)).sort();
  if (unsupported.length > 0) {
    throw new PipelineOperationError(
      "pipeline_input_invalid",
      `Unsupported pipeline operation fields: ${unsupported.join(", ")}.`,
    );
  }
}

function operation(raw: unknown): PipelineOperation {
  if (raw === "trigger" || raw === "retry_failed_sources") return raw;
  throw new PipelineOperationError("pipeline_input_invalid", "operation must be trigger or retry_failed_sources.");
}

function previewInput(body: Record<string, unknown>, forced?: {
  operation: PipelineOperation;
  originalRunId?: string;
}): PipelineOperationPreviewInput {
  return {
    operation: forced?.operation ?? operation(body.operation),
    sourceIds: body.sourceIds as string[] | undefined,
    originalRunId: forced?.originalRunId ?? body.originalRunId as string | undefined,
  };
}

function commandInput(body: Record<string, unknown>, forced?: {
  operation: PipelineOperation;
  originalRunId?: string;
}): PipelineOperationCommandInput {
  return {
    ...previewInput(body, forced),
    idempotencyKey: String(body.idempotencyKey ?? ""),
    reason: String(body.reason ?? ""),
  };
}

async function authorizePipelineOperator(request: Request): Promise<PipelineOperator> {
  if (request.oauth) {
    const requiredScope = String(env.OAUTH2_PIPELINE_OPERATE_SCOPE || "pipeline:operate").trim();
    if (requiredScope && !request.oauth.scopes.includes(requiredScope)) {
      throw createApiError(403, `OAuth token lacks ${requiredScope} scope.`, "pipeline_scope_required");
    }
    if (!request.oauth.subject || !request.oauth.clientId || !request.oauth.tokenExpiresAt) {
      throw createApiError(401, "OAuth pipeline operator identity is incomplete.", "pipeline_oauth_identity_invalid");
    }
    const expiresAt = new Date(request.oauth.tokenExpiresAt * 1_000);
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
      throw createApiError(401, "OAuth pipeline operator token is expired.", "pipeline_oauth_identity_invalid");
    }
    return {
      actorId: request.oauth.subject,
      clientId: request.oauth.clientId,
      scopes: [PIPELINE_OPERATION_SCOPE],
      tokenId: crypto.createHash("sha256").update(request.oauth.cnfJkt).digest("hex"),
      expiresAt: expiresAt.toISOString(),
    };
  }

  const context = await internalAuthBoundary().authorizeRequest(request);
  return {
    actorId: context.username,
    clientId: "daily_ev_api:internal_auth",
    scopes: [PIPELINE_OPERATION_SCOPE],
    tokenId: context.jti,
    expiresAt: context.expiresAt,
  };
}

function sendPipelineOperationError(reply: Response, error: unknown) {
  if (!(error instanceof PipelineOperationError)) return sendError(reply, error);
  const statusCode = error.code === "pipeline_scope_required" ? 403
    : error.code === "pipeline_command_not_found" || error.code === "pipeline_run_not_found" ? 404
      : error.code === "pipeline_rate_limited" ? 429
        : error.code === "pipeline_input_invalid" || error.code === "pipeline_source_limit" ? 400
          : 409;
  return reply.status(statusCode).json({ detail: error.message, code: error.code });
}

export function createPipelineRouter(dependencies: PipelineRouterDependencies = {}) {
  const router = Router();
  const inspectPreflight = dependencies.inspectPreflight ?? inspectPipelinePreflight;
  const pipelineOperations = dependencies.pipelineOperations ?? pipelineOperationsService();
  const authorizeOperator = dependencies.authorizePipelineOperator ?? authorizePipelineOperator;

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

  router.post("/pipeline/operations/preview", async (request, reply) => {
    try {
      const operator = await authorizeOperator(request);
      const body = requestBody(request.body);
      rejectUnknownFields(body, ["operation", "sourceIds", "originalRunId"]);
      return reply.json(await pipelineOperations.preview(operator, previewInput(body)));
    } catch (error) {
      return sendPipelineOperationError(reply, error);
    }
  });

  router.post("/pipeline/operations/prepare", async (request, reply) => {
    let preflight: PipelinePreflightResult | null = null;
    try {
      const operator = await authorizeOperator(request);
      const body = requestBody(request.body);
      rejectUnknownFields(body, ["operation", "sourceIds", "originalRunId", "idempotencyKey", "reason"]);
      preflight = await requireReadyPreflight(reply);
      if (!preflight) return;
      const prepared = await pipelineOperations.prepareMutation(operator, commandInput(body));
      return reply.json({ ...prepared, preflight });
    } catch (error) {
      return sendPipelineOperationError(reply, error);
    }
  });

  const acceptOperation = async (
    request: Request,
    reply: Response,
    forced?: { operation: PipelineOperation; originalRunId?: string },
  ) => {
    let preflight: PipelinePreflightResult | null = null;
    try {
      const operator = await authorizeOperator(request);
      const body = requestBody(request.body);
      const allowed = forced
        ? ["sourceIds", "idempotencyKey", "reason", "confirmation"]
        : ["operation", "sourceIds", "originalRunId", "idempotencyKey", "reason", "confirmation"];
      rejectUnknownFields(body, allowed);
      preflight = await requireReadyPreflight(reply);
      if (!preflight) return;
      const receipt = await pipelineOperations.accept(
        operator,
        commandInput(body, forced),
        String(body.confirmation ?? ""),
      );
      return reply.status(202).json({ ...receipt, generatedPostId: null, preflight });
    } catch (error) {
      return sendPipelineOperationError(reply, error);
    }
  };

  router.post("/pipeline/operations/accept", (request, reply) => acceptOperation(request, reply));

  // Kept as compatibility aliases, but they now only enqueue an ingestion-only
  // command through the authoritative command/audit/outbox transaction.
  router.post("/pipeline/run", (request, reply) => acceptOperation(request, reply, { operation: "trigger" }));
  router.post("/pipeline/run/async", (request, reply) => acceptOperation(request, reply, { operation: "trigger" }));

  router.get("/pipeline/operations/:commandId/status", async (request, reply) => {
    try {
      const operator = await authorizeOperator(request);
      return reply.json(await pipelineOperations.status(operator, String(request.params.commandId || "")));
    } catch (error) {
      return sendPipelineOperationError(reply, error);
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

    const normalizedRows = rows.map((row: any) => ({
      ...row,
      id: String(row?.id ?? row?._id ?? ""),
      durationMs: resolveWallClockDurationMs(row),
    }));

    reply.json({
      items: normalizedRows,
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + normalizedRows.length < total,
    });
  });

  router.get("/pipeline/runs/:runId", async (request, reply) => {
    const run = await PipelineRunModel.findById(request.params.runId).lean();
    if (!run) return reply.status(404).json({ detail: "Pipeline run not found" });
    reply.json({
      ...run,
      id: String((run as any)?.id ?? (run as any)?._id ?? ""),
      durationMs: resolveWallClockDurationMs(run as Record<string, any>),
    });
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
      run: { ...run, durationMs: resolveWallClockDurationMs(run), summary },
      post,
      selectedArticles,
      newsletter,
    });
  });

  router.post("/pipeline/runs/:runId/recover", async (request, reply) => {
    return acceptOperation(request, reply, {
      operation: "retry_failed_sources",
      originalRunId: String(request.params.runId || ""),
    });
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
