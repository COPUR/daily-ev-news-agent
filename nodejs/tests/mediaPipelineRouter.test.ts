import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaPipelineRouter } from "../src/routes/mediaPipeline.js";

function app(workRoot: string, opts?: { allowAuth?: boolean }) {
  const a = express();
  a.use(express.json());
  a.use(
    createMediaPipelineRouter({
      workRoot,
      ...(opts?.allowAuth !== false
        ? { authorizeOperator: async () => ({ actorId: "op_test", role: "operator" }) }
        : {}),
    }),
  );
  return a;
}

describe("media-pipeline router (functional, default wiring = HTTP worker from env)", () => {
  const saved = process.env.MEDIA_WORKER_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.MEDIA_WORKER_URL;
    else process.env.MEDIA_WORKER_URL = saved;
  });

  it("enforces pipeline:operate scope and non-expired tokens when request.oauth is present", async () => {
    const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mp-oauth-"));
    const makeOauthApp = (oauth: Record<string, unknown>) => {
      const ex = express();
      ex.use(express.json());
      ex.use((req, _res, next) => {
        (req as unknown as { oauth: unknown }).oauth = oauth;
        next();
      });
      ex.use(createMediaPipelineRouter({ workRoot }));
      return ex;
    };

    const missingScope = await request(makeOauthApp({
      subject: "sub-1",
      clientId: "cli-1",
      scopes: ["news:write"],
      tokenExpiresAt: Math.floor(Date.now() / 1000) + 300,
    })).get("/media-pipeline/stages");
    expect(missingScope.status).toBe(403);
    expect(missingScope.body.code).toBe("pipeline_scope_required");

    const expired = await request(makeOauthApp({
      subject: "sub-1",
      clientId: "cli-1",
      scopes: ["pipeline:operate"],
      tokenExpiresAt: Math.floor(Date.now() / 1000) - 10,
    })).get("/media-pipeline/stages");
    expect(expired.status).toBe(401);

    const allowed = await request(makeOauthApp({
      subject: "sub-1",
      clientId: "cli-1",
      scopes: ["pipeline:operate"],
      tokenExpiresAt: Math.floor(Date.now() / 1000) + 300,
    })).get("/media-pipeline/stages");
    expect(allowed.status).toBe(200);
  });

  it("denies unauthenticated requests when no auth boundary override is granted", async () => {
    const a = app(fs.mkdtempSync(path.join(os.tmpdir(), "mp-unauth-")), { allowAuth: false });
    expect((await request(a).get("/media-pipeline/stages")).status).toBe(401);
    expect((await request(a).get("/media-pipeline/runs")).status).toBe(401);
    expect((await request(a).post("/media-pipeline/runs").send({ seed: "tesla-fsd-eu" })).status).toBe(401);
  });

  it("rejects path traversal runId values with 400 and { detail, code }", async () => {
    const a = app(fs.mkdtempSync(path.join(os.tmpdir(), "mp-trav-")));
    const res = await request(a).get("/media-pipeline/runs/..%2F..%2Fpackage");
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_media_run_id");
    expect(typeof res.body.detail).toBe("string");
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
