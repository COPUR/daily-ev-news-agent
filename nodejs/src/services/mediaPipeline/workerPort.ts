import type { ShortCompositingPlan } from "./compositing.js";
import type { TimelineFitPlan } from "./dialogue.js";
import type { MediaPipelineSettings, MediaPipelineStageName, MediaStageResult } from "./types.js";

export interface StageContext {
  runId: string;
  workDir: string;
  settings: MediaPipelineSettings;
  seed?: string;
  previous: Record<string, MediaStageResult>;
  compositingPlan?: ShortCompositingPlan;
  tonePrompt?: string;
  dialoguePrompt?: string;
  timelineFit?: TimelineFitPlan;
}

export interface MediaStageWorker {
  run(stage: MediaPipelineStageName, ctx: StageContext): Promise<Record<string, unknown>>;
}
