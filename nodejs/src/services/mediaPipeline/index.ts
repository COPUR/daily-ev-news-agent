import path from "node:path";
import { resolveMediaPipelineWorkRoot } from "../../config/env.js";
import { FileMediaRunStore } from "../../infrastructure/mediaPipeline/fileRunStore.js";
import { mediaWorkerFromEnv } from "../../infrastructure/mediaPipeline/httpWorker.js";
import { MediaPipelineService } from "./service.js";
import type { MediaStageWorker } from "./workerPort.js";

const envWorker: MediaStageWorker = {
  run: (stage, ctx) => mediaWorkerFromEnv().run(stage, ctx),
};

export function createDefaultMediaPipelineService(workRoot?: string): MediaPipelineService {
  const root = workRoot || resolveMediaPipelineWorkRoot();
  return new MediaPipelineService(new FileMediaRunStore(path.join(root, "runs")), envWorker);
}

export { MediaPipelineService } from "./service.js";
export { InvalidMediaRunIdError, parseSafeMediaRunId, type MediaRunStore } from "./store.js";
export { defaultMediaSettings } from "./defaultSettings.js";
export {
  MediaPipelineConfigError,
  resolveMediaPipelineSettingsFromEnv,
  validateMediaPipelineSettings,
  type TtsVoiceMode,
  type VideoProfileName,
} from "./config.js";
export * from "./types.js";
export type { MediaStageWorker, StageContext } from "./workerPort.js";
