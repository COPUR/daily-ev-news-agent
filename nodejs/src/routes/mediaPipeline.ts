import path from "node:path";
import { Router, type Request, type Response } from "express";
import { MediaPipelineService } from "../services/mediaPipeline/service.js";
import { FileMediaRunStore } from "../services/mediaPipeline/store.js";
import { resolveMediaPipelineWorkRoot } from "../config/env.js";
import { mediaWorkerFromEnv } from "../services/mediaPipeline/httpWorker.js";
import type { MediaStageWorker } from "../services/mediaPipeline/workerPort.js";
import { defaultMediaSettings } from "../services/mediaPipeline/defaultSettings.js";

export interface MediaPipelineRouterDependencies {
  service?: MediaPipelineService;
  workRoot?: string;
}

/**
 * Default wiring: stages run on the external worker (COPUR/den-shorts-worker) at MEDIA_WORKER_URL.
 * The env is read per stage call so DEN boots without the worker; a missing URL fails the run, not the app.
 */
const envWorker: MediaStageWorker = {
  run: (stage, ctx) => mediaWorkerFromEnv().run(stage, ctx),
};

function defaultService(workRoot: string): MediaPipelineService {
  return new MediaPipelineService(new FileMediaRunStore(path.join(workRoot, "runs")), envWorker);
}

export function createMediaPipelineRouter(deps: MediaPipelineRouterDependencies = {}): Router {
  const workRoot = deps.workRoot || resolveMediaPipelineWorkRoot();
  const service = deps.service ?? defaultService(workRoot);
  const router = Router();

  router.get("/media-pipeline/stages", (_request: Request, reply: Response) => {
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
      settings: defaultMediaSettings,
    });
  });

  router.get("/media-pipeline/runs", async (_request: Request, reply: Response) => {
    reply.json({ data: await service.list(50) });
  });

  router.get("/media-pipeline/runs/:runId", async (request: Request, reply: Response) => {
    const run = await service.get(String(request.params.runId));
    if (!run) {
      reply.status(404).json({ error: "media_pipeline_run_not_found" });
      return;
    }
    reply.json({ data: run });
  });

  router.post("/media-pipeline/runs", async (request: Request, reply: Response) => {
    const body = (request.body && typeof request.body === "object") ? request.body as Record<string, unknown> : {};
    const seed = typeof body.seed === "string" ? body.seed : "tesla-fsd-eu";
    const trigger = body.trigger === "dashboard" || body.trigger === "manual" ? body.trigger : "api";
    const workDir = path.join(workRoot, "work", `seed-${Date.now()}`);
    const run = await service.start({ trigger, seed, workDir, publishEnabled: false });
    reply.status(202).json({ data: run });
  });

  return router;
}
