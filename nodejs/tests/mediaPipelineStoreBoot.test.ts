import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaPipelineRouter } from "../src/routes/mediaPipeline.js";
import { FileMediaRunStore } from "../src/services/mediaPipeline/store.js";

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
  });

  it("the default router boots and serves reads even when the work root cannot be created", async () => {
    const app = express();
    app.use(express.json());
    expect(() => app.use(createMediaPipelineRouter({ workRoot: path.join(readOnlyParent(), "media") }))).not.toThrow();
    expect((await request(app).get("/media-pipeline/runs")).body).toEqual({ data: [] });
    expect((await request(app).get("/media-pipeline/stages")).status).toBe(200);
  });
});
