import crypto from "node:crypto";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import { env, resolveMediaPipelineWorkRoot } from "../config/env.js";
import { createMongoShortsPublishingDeps } from "../infrastructure/mongodb/shortsPublishingRepository.js";
import { channelModeService } from "../services/channels/index.js";
import { platformAdminService } from "../services/platformAdmin/index.js";
import {
  ShortsPublishingService,
  createDefaultShortsAdapters,
  type ShortsPublishCommand,
} from "../services/shortsPublishing/index.js";
import {
  MediaPipelineService,
  createDefaultMediaPipelineService,
  parseSafeMediaRunId,
  resolveMediaPipelineSettingsFromEnv,
} from "../services/mediaPipeline/index.js";
import { createApiError, sendError } from "./http.js";

export interface MediaOperatorIdentity {
  actorId: string;
  role: string;
}

export interface MediaPipelineRouterDependencies {
  service?: MediaPipelineService;
  shortsService?: ShortsPublishingService;
  workRoot?: string;
  authorizeOperator?: (request: Request) => Promise<MediaOperatorIdentity>;
}

async function defaultAuthorizeMediaOperator(request: Request): Promise<MediaOperatorIdentity> {
  if (request.oauth) {
    const requiredScope = String(env.OAUTH2_PIPELINE_OPERATE_SCOPE || "pipeline:operate").trim();
    if (requiredScope && !request.oauth.scopes.includes(requiredScope)) {
      throw createApiError(403, `OAuth token lacks ${requiredScope} scope.`, "pipeline_scope_required");
    }
    if (!request.oauth.subject || !request.oauth.clientId || !request.oauth.tokenExpiresAt) {
      throw createApiError(401, "OAuth pipeline operator identity is incomplete.", "pipeline_oauth_identity_invalid");
    }
    if (request.oauth.tokenExpiresAt * 1_000 <= Date.now()) {
      throw createApiError(401, "OAuth pipeline operator token is expired.", "pipeline_oauth_identity_invalid");
    }
    return { actorId: request.oauth.subject, role: "operator" };
  }

  const context = await platformAdminService().authorizeOperatorAccess(request);
  return { actorId: context.username, role: context.role };
}

export function createMediaPipelineRouter(deps: MediaPipelineRouterDependencies = {}): Router {
  const workRoot = deps.workRoot || resolveMediaPipelineWorkRoot();
  const service = deps.service ?? createDefaultMediaPipelineService(workRoot);
  let cachedShortsService: ShortsPublishingService | null = deps.shortsService ?? null;
  const resolveShortsService = (): ShortsPublishingService => {
    if (!cachedShortsService) {
      cachedShortsService = new ShortsPublishingService(
        createDefaultShortsAdapters(),
        createMongoShortsPublishingDeps({ channelModes: channelModeService() }),
      );
    }
    return cachedShortsService;
  };
  const authorize = deps.authorizeOperator ?? defaultAuthorizeMediaOperator;
  const router = Router();

  router.get("/media-pipeline/stages", async (request: Request, reply: Response) => {
    try {
      await authorize(request);
      reply.json({
        stages: [
          "news",
          "script_dialogue",
          "reference_cleanup",
          "tts_two_speaker",
          "audio_qa",
          "asset_fetch",
          "render_9x16",
          "human_approval",
          "publish",
        ],
        publishDefault: "disabled",
        settings: resolveMediaPipelineSettingsFromEnv(),
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/media-pipeline/runs", async (request: Request, reply: Response) => {
    try {
      await authorize(request);
      reply.json({ data: await service.list(50) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/media-pipeline/runs/:runId", async (request: Request, reply: Response) => {
    try {
      await authorize(request);
      const safeRunId = parseSafeMediaRunId(request.params.runId);
      const run = await service.get(safeRunId);
      if (!run) {
        throw createApiError(404, "Media pipeline run not found.", "media_pipeline_run_not_found");
      }
      reply.json({ data: run });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/media-pipeline/runs", async (request: Request, reply: Response) => {
    try {
      await authorize(request);
      const body = (request.body && typeof request.body === "object")
        ? request.body as Record<string, unknown>
        : {};
      const seed = typeof body.seed === "string" ? body.seed : "tesla-fsd-eu";
      const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : undefined;
      const trigger = body.trigger === "dashboard" || body.trigger === "manual" ? body.trigger : "api";
      const workDir = path.join(workRoot, "work", crypto.randomUUID());
      const run = await service.start({ trigger, seed, idempotencyKey, workDir, publishEnabled: false });
      reply.status(202).json({ data: run });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/media-pipeline/shorts/publish", async (request: Request, reply: Response) => {
    try {
      await authorize(request);
      const command = (request.body && typeof request.body === "object"
        ? request.body
        : {}) as ShortsPublishCommand;
      const result = await resolveShortsService().publish(command);
      reply.status(200).json({ data: result });
    } catch (error) {
      sendError(reply, error);
    }
  });

  return router;
}
