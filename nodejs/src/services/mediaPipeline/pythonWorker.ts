import { spawn } from "node:child_process";
import path from "node:path";
import type { MediaStageWorker, StageContext } from "./workerPort.js";
import type { MediaPipelineStageName } from "./types.js";

/**
 * Runs one media-pipeline stage in the repo's Python worker.
 * The worker path is the in-repo package (media-pipeline/), never a stand-in script outside the repo.
 */
export class PythonMediaStageWorker implements MediaStageWorker {
  private readonly pythonBin: string;
  private readonly workerDir: string;
  constructor(pythonBin: string, workerDir: string) {
    this.pythonBin = pythonBin;
    this.workerDir = workerDir;
  }

  run(stage: MediaPipelineStageName, ctx: StageContext): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const args = [
        "-m",
        "media_pipeline.cli",
        "--stage",
        stage,
        "--run-id",
        ctx.runId,
        "--work-dir",
        ctx.workDir,
        "--settings-json",
        JSON.stringify(ctx.settings),
      ];
      if (ctx.seed) args.push("--seed", ctx.seed);
      const child = spawn(this.pythonBin, args, {
        cwd: this.workerDir,
        env: { ...process.env, PYTHONPATH: this.workerDir },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`${stage} worker exited ${code}: ${stderr.slice(-800)}`));
          return;
        }
        try {
          const line = stdout.trim().split("\n").filter(Boolean).at(-1) ?? "{}";
          resolve(JSON.parse(line) as Record<string, unknown>);
        } catch (error) {
          reject(new Error(`${stage} worker produced invalid JSON: ${String(error)}`));
        }
      });
    });
  }
}

export function defaultWorkerDir(repoRoot = process.cwd()): string {
  const fs = require("node:fs") as typeof import("node:fs");
  const candidates = [
    path.resolve(repoRoot, "media-pipeline"),
    path.resolve(repoRoot, "..", "media-pipeline"),
    path.resolve(process.cwd(), "media-pipeline"),
    path.resolve(process.cwd(), "..", "media-pipeline"),
  ];
  return candidates.find((c) => fs.existsSync(c)) ?? candidates[0];
}
