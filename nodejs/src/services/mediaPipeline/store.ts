import fs from "node:fs";
import path from "node:path";
import type { MediaPipelineRun } from "./types.js";

export interface MediaRunStore {
  put(run: MediaPipelineRun): Promise<void>;
  get(id: string): Promise<MediaPipelineRun | null>;
  list(limit?: number): Promise<MediaPipelineRun[]>;
}

export class FileMediaRunStore implements MediaRunStore {
  private readonly root: string;
  /** No filesystem access here: the app container runs as non-root with a read-only /app, so the root is created on first write. */
  constructor(root: string) {
    this.root = root;
  }

  async put(run: MediaPipelineRun): Promise<void> {
    fs.mkdirSync(this.root, { recursive: true });
    const file = path.join(this.root, `${run.id}.json`);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(run, null, 2));
    fs.renameSync(tmp, file);
  }

  async get(id: string): Promise<MediaPipelineRun | null> {
    const file = path.join(this.root, `${id}.json`);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as MediaPipelineRun;
  }

  async list(limit = 50): Promise<MediaPipelineRun[]> {
    if (!fs.existsSync(this.root)) return [];
    const files = fs.readdirSync(this.root).filter((f) => f.endsWith(".json") && !f.endsWith(".tmp.json"));
    const runs = files.map((f) => JSON.parse(fs.readFileSync(path.join(this.root, f), "utf8")) as MediaPipelineRun);
    return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit);
  }
}
