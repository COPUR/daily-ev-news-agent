import crypto from "node:crypto";
import { Router, type Request, type Response } from "express";
import { env } from "../config/env.js";
import { inspectPipelinePreflight } from "../infrastructure/pipeline/pipelinePreflightAdapter.js";
import type { PipelinePreflightResult } from "../services/pipelinePreflight.js";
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
import { pipelineRunsQueryService, type PipelineRunsQueryService } from "../services/pipelineRuns/index.js";
import { createApiError, sendError } from "./http.js";

export interface PipelineRouterDependencies {
  inspectPreflight?: () => Promise<PipelinePreflightResult>;
  pipelineOperations?: Pick<PipelineOperationsService, "preview" | "prepareMutation" | "accept" | "status">;
  pipelineRunsQuery?: Pick<PipelineRunsQueryService, "listRunsPage" | "getRunById" | "getRunTrace" | "getRunOutput" | "listRunLogsPage">;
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
  const resolveRunsQuery = () => dependencies.pipelineRunsQuery ?? pipelineRunsQueryService();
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
    reply.json(await resolveRunsQuery().listRunsPage({
      limit: request.query.limit,
      offset: request.query.offset,
      sortBy: request.query.sortBy,
      sortDir: request.query.sortDir,
    }));
  });

  router.get("/pipeline/runs/:runId", async (request, reply) => {
    const run = await resolveRunsQuery().getRunById(String(request.params.runId || ""));
    if (!run) return reply.status(404).json({ detail: "Pipeline run not found" });
    return reply.json(run);
  });

  router.get("/pipeline/runs/:runId/trace", async (request, reply) => {
    const trace = await resolveRunsQuery().getRunTrace(String(request.params.runId || ""));
    if (!trace) return reply.status(404).json({ detail: "Pipeline run not found" });
    return reply.json(trace);
  });

  router.get("/pipeline/runs/:runId/output", async (request, reply) => {
    const output = await resolveRunsQuery().getRunOutput(String(request.params.runId || ""));
    if (!output) return reply.status(404).json({ detail: "Pipeline run not found" });
    return reply.json(output);
  });

  router.post("/pipeline/runs/:runId/recover", async (request, reply) => {
    return acceptOperation(request, reply, {
      operation: "retry_failed_sources",
      originalRunId: String(request.params.runId || ""),
    });
  });

  router.get("/pipeline/runs/:runId/logs/page", async (request, reply) => {
    reply.json(await resolveRunsQuery().listRunLogsPage({
      runId: String(request.params.runId || ""),
      level: request.query.level,
      limit: request.query.limit,
      offset: request.query.offset,
      sortDir: request.query.sortDir,
    }));
  });

  return router;
}
