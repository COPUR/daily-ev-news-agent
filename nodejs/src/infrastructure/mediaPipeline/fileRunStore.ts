import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseSafeMediaRunId, type MediaRunStore } from "../../services/mediaPipeline/store.js";
import type { MediaPipelineRun } from "../../services/mediaPipeline/types.js";

const MAX_RETAINED_RUNS = 200;

export class FileMediaRunStore implements MediaRunStore {
  private readonly root: string;

  /** No filesystem access in constructor: the container runs as non-root with a read-only /app. */
  constructor(root: string) {
    this.root = root;
  }

  private resolveSafePath(id: string): string {
    const safeId = parseSafeMediaRunId(id);
    const resolvedRoot = path.resolve(this.root);
    const target = path.resolve(resolvedRoot, `${safeId}.json`);
    if (!target.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`Invalid media run id path traversal attempt`);
    }
    return target;
  }

  private pruneOldRuns(): void {
    if (!fs.existsSync(this.root)) return;
    const files = fs
      .readdirSync(this.root)
      .filter((f) => f.endsWith(".json") && !f.includes(".tmp"));
    if (files.length <= MAX_RETAINED_RUNS) return;
    const withStat = files
      .map((f) => {
        const full = path.join(this.root, f);
        try {
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((x): x is { full: string; mtimeMs: number } => x !== null)
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    const removeCount = withStat.length - MAX_RETAINED_RUNS;
    for (let i = 0; i < removeCount; i += 1) {
      fs.rmSync(withStat[i]!.full, { force: true });
    }
  }

  async put(run: MediaPipelineRun): Promise<void> {
    const file = this.resolveSafePath(run.id);
    fs.mkdirSync(this.root, { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(run, null, 2));
      fs.renameSync(tmp, file);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
    this.pruneOldRuns();
  }

  async get(id: string): Promise<MediaPipelineRun | null> {
    const file = this.resolveSafePath(id);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as MediaPipelineRun;
  }

  async list(limit = 50): Promise<MediaPipelineRun[]> {
    if (!fs.existsSync(this.root)) return [];
    const boundedLimit = Math.max(1, Math.min(limit, MAX_RETAINED_RUNS));
    const files = fs
      .readdirSync(this.root)
      .filter((f) => f.endsWith(".json") && !f.includes(".tmp"));
    const withStat = files
      .map((f) => {
        const full = path.join(this.root, f);
        try {
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((x): x is { full: string; mtimeMs: number } => x !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, boundedLimit * 2);
    const runs = withStat.map((entry) => JSON.parse(fs.readFileSync(entry.full, "utf8")) as MediaPipelineRun);
    return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, boundedLimit);
  }

  async findByIdempotencyKey(key: string): Promise<MediaPipelineRun | null> {
    const trimmed = key.trim();
    if (!trimmed) return null;
    const recent = await this.list(MAX_RETAINED_RUNS);
    return recent.find((r) => r.idempotencyKey === trimmed) ?? null;
  }
}
