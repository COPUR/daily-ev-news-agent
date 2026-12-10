import type { MediaPipelineRun } from "./types.js";

const SAFE_MEDIA_RUN_ID_RE = /^mpr_[A-Za-z0-9_-]{1,80}$/;

export class InvalidMediaRunIdError extends Error {
  readonly statusCode = 400;
  readonly code = "invalid_media_run_id";

  constructor(id: string) {
    super(`Invalid media run id '${id.slice(0, 48)}'`);
    this.name = "InvalidMediaRunIdError";
  }
}

export function parseSafeMediaRunId(rawId: unknown): string {
  const id = String(rawId ?? "").trim();
  if (!SAFE_MEDIA_RUN_ID_RE.test(id) || id.includes("..")) {
    throw new InvalidMediaRunIdError(id);
  }
  return id;
}

export interface MediaRunStore {
  put(run: MediaPipelineRun): Promise<void>;
  get(id: string): Promise<MediaPipelineRun | null>;
  list(limit?: number): Promise<MediaPipelineRun[]>;
  findByIdempotencyKey?(key: string): Promise<MediaPipelineRun | null>;
}
