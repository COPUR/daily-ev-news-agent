import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaPipelineRouter } from "../src/routes/mediaPipeline.js";

function app(workRoot: string) {
  const a = express();
  a.use(express.json());
  a.use(createMediaPipelineRouter({ workRoot }));
  return a;
}

describe("media-pipeline router (functional, default wiring = HTTP worker from env)", () => {
  const saved = process.env.MEDIA_WORKER_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.MEDIA_WORKER_URL;
    else process.env.MEDIA_WORKER_URL = saved;
  });

  it("boots without MEDIA_WORKER_URL and lists stages with publish disabled", async () => {
    delete process.env.MEDIA_WORKER_URL;
    const res = await request(app(fs.mkdtempSync(path.join(os.tmpdir(), "mp-router-")))).get("/media-pipeline/stages");
    expect(res.status).toBe(200);
    expect(res.body.publishDefault).toBe("disabled");
    expect(res.body.stages).toContain("human_approval");
  });

  it("records a failed run with a clear config error when MEDIA_WORKER_URL is missing", async () => {
    delete process.env.MEDIA_WORKER_URL;
    const a = app(fs.mkdtempSync(path.join(os.tmpdir(), "mp-router-")));
    const started = await request(a).post("/media-pipeline/runs").send({ seed: "tesla-fsd-eu", trigger: "dashboard" });
    expect(started.status).toBe(202);
    const run = started.body.data;
    expect(run.publishEnabled).toBe(false);
    expect(run.status).toBe("failed");
    expect(run.stages[0].error).toMatch(/MEDIA_WORKER_URL is required/);
    const fetched = await request(a).get(`/media-pipeline/runs/${run.id}`);
    expect(fetched.status).toBe(200);
    expect((await request(a).get("/media-pipeline/runs")).body.data.length).toBeGreaterThan(0);
    expect((await request(a).get("/media-pipeline/runs/mpr_missing")).status).toBe(404);
  });
});
