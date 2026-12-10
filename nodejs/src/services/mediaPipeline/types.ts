export const MEDIA_PIPELINE_STAGES = [
  "news",
  "script_dialogue",
  "reference_cleanup",
  "tts_two_speaker",
  "audio_qa",
  "asset_fetch",
  "render_9x16",
  "human_approval",
  "publish",
] as const;

export type MediaPipelineStageName = (typeof MEDIA_PIPELINE_STAGES)[number];

export type MediaStageStatus = "pending" | "running" | "success" | "failed" | "skipped" | "blocked";

export type MediaRunStatus = "running" | "awaiting_approval" | "success" | "failed";

export interface MediaStageResult {
  name: MediaPipelineStageName;
  status: MediaStageStatus;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  output?: Record<string, unknown>;
  error?: string;
}

export interface MediaPipelineRun {
  id: string;
  kind: "media_shorts";
  trigger: "api" | "dashboard" | "manual";
  status: MediaRunStatus;
  publishEnabled: false;
  startedAt: string;
  finishedAt: string | null;
  stages: MediaStageResult[];
  outputPath: string | null;
  configFingerprint: string;
  idempotencyKey?: string;
  seed?: string;
}

export interface MediaPipelineSettings {
  schema_version: 2;
  language: string;
  domains: Record<string, { screens: Record<string, { features: Record<string, Record<string, unknown>> }> }>;
}

export function feature(settings: MediaPipelineSettings, path: string): Record<string, unknown> {
  const [domain, screen, name] = path.split(".");
  const value = settings.domains[domain]?.screens[screen]?.features[name];
  if (!value) throw new Error(`missing settings feature ${path}`);
  return value;
}
