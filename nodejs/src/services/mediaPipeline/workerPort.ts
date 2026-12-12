import type { MediaPipelineSettings, MediaPipelineStageName, MediaStageResult } from "./types.js";

export interface StageContext {
  runId: string;
  workDir: string;
  settings: MediaPipelineSettings;
  seed?: string;
  previous: Record<string, MediaStageResult>;
}

export interface MediaStageWorker {
  run(stage: MediaPipelineStageName, ctx: StageContext): Promise<Record<string, unknown>>;
}
