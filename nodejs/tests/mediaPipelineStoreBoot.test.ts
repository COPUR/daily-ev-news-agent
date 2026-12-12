import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaPipelineRouter } from "../src/routes/mediaPipeline.js";
import { FileMediaRunStore } from "../src/infrastructure/mediaPipeline/fileRunStore.js";

const readOnlyDirs: string[] = [];
function readOnlyParent(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mp-ro-"));
  fs.chmodSync(dir, 0o500);
  readOnlyDirs.push(dir);
  return dir;
}

describe("media pipeline store does not block app boot (container runs as non-root, /app read-only)", () => {
  afterEach(() => {
    for (const dir of readOnlyDirs.splice(0)) fs.chmodSync(dir, 0o700);
  });

  it("constructing the store does not touch the filesystem; reads on a missing root are empty", async () => {
    const root = path.join(readOnlyParent(), "runs");
    const store = new FileMediaRunStore(root);
    await expect(store.list()).resolves.toEqual([]);
    await expect(store.get("mpr_missing")).resolves.toBeNull();
    expect(fs.existsSync(root)).toBe(false);
  });

  it("creates the root lazily on first write", async () => {
    const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mp-lazy-")), "nested", "runs");
    const store = new FileMediaRunStore(root);
    await store.put({ id: "mpr_1", startedAt: "2026-12-09T00:00:00.000Z" } as never);
    expect((await store.list()).map((r) => r.id)).toEqual(["mpr_1"]);
    await expect(store.get("../package")).rejects.toThrow(/invalid media run id/i);
    await expect(store.put({ id: "../../evil", startedAt: "2026-12-09T00:00:00.000Z" } as never)).rejects.toThrow(/invalid media run id/i);
  });

  it("enforces bounded retention by pruning oldest run files beyond MAX_RETAINED_RUNS", async () => {
    const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mp-prune-")), "runs");
    const store = new FileMediaRunStore(root);
    for (let i = 1; i <= 203; i += 1) {
      await store.put({
        id: `mpr_prune_${String(i).padStart(3, "0")}`,
        startedAt: new Date(Date.UTC(2026, 11, 9, 0, 0, i)).toISOString(),
      } as never);
    }
    const files = fs.readdirSync(root).filter((f) => f.endsWith(".json"));
    expect(files.length).toBeLessThanOrEqual(200);
    expect(await store.findByIdempotencyKey("")).toBeNull();
  });

  it("the default router boots and serves authorized reads even when the work root cannot be created", async () => {
    const app = express();
    app.use(express.json());
    expect(() =>
      app.use(
        createMediaPipelineRouter({
          workRoot: path.join(readOnlyParent(), "media"),
          authorizeOperator: async () => ({ actorId: "op_test", role: "operator" }),
        }),
      ),
    ).not.toThrow();
    expect((await request(app).get("/media-pipeline/runs")).body).toEqual({ data: [] });
    expect((await request(app).get("/media-pipeline/stages")).status).toBe(200);
  });
});
