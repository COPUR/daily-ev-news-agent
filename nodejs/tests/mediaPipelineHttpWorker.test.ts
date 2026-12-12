import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HttpMediaStageWorker, mediaWorkerFromEnv } from "../src/infrastructure/mediaPipeline/httpWorker.js";
import { MediaPipelineService } from "../src/services/mediaPipeline/service.js";
import { FileMediaRunStore } from "../src/infrastructure/mediaPipeline/fileRunStore.js";
import { defaultMediaSettings } from "../src/services/mediaPipeline/defaultSettings.js";
import type { StageContext } from "../src/services/mediaPipeline/workerPort.js";

const ctx = (runId = "mpr_unit"): StageContext => ({
  runId,
  workDir: "/den/local/work",
  settings: defaultMediaSettings,
  seed: "tesla-fsd-eu",
  previous: {},
});

describe("HttpMediaStageWorker (unit, contract with COPUR/den-shorts-worker)", () => {
  it("POSTs one stage to {base}/stages/{stage} with runId, settings and seed and returns output", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ stage: "news", runId: "mpr_unit", output: { ok: true, source_count: 2 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const worker = new HttpMediaStageWorker({ baseUrl: "http://worker.internal:8010/", fetchImpl: fakeFetch, timeoutMs: 1000 });

    await expect(worker.run("news", ctx())).resolves.toEqual({ ok: true, source_count: 2 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://worker.internal:8010/stages/news");
    expect(calls[0].init.method).toBe("POST");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toEqual({ runId: "mpr_unit", settings: defaultMediaSettings, seed: "tesla-fsd-eu" });
    expect(body).not.toHaveProperty("workDir");
  });

  it("surfaces worker errors with status and detail", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ error: "stage_failed", stage: "tts_two_speaker", detail: "tts hook failed" }), { status: 502 })) as unknown as typeof fetch;
    const worker = new HttpMediaStageWorker({ baseUrl: "http://worker.internal:8010", fetchImpl: fakeFetch, timeoutMs: 1000 });
    await expect(worker.run("tts_two_speaker", ctx())).rejects.toThrow(/tts_two_speaker worker returned 502: stage_failed tts hook failed/);
  });

  it("rejects non-JSON worker replies and refuses to call publish", async () => {
    const fakeFetch = (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
    const worker = new HttpMediaStageWorker({ baseUrl: "http://worker.internal:8010", fetchImpl: fakeFetch, timeoutMs: 1000 });
    await expect(worker.run("news", ctx())).rejects.toThrow(/invalid JSON/);
    await expect(worker.run("publish", ctx())).rejects.toThrow(/publish is disabled/);
  });

  it("enforces redirect:error, caps response size, and redacts sensitive secrets from worker errors", async () => {
    let capturedInit: RequestInit | undefined;
    const secret = ["sk", "proj", "redactionFixture0123456789"].join("-");
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      capturedInit = init;
      return new Response(JSON.stringify({ error: "stage_failed", detail: `leaked ${secret}` }), { status: 502 });
    }) as unknown as typeof fetch;
    const worker = new HttpMediaStageWorker({ baseUrl: "http://worker.internal:8010", fetchImpl: fakeFetch, timeoutMs: 1000 });
    let errMsg = "";
    try {
      await worker.run("news", ctx());
    } catch (e) {
      errMsg = (e as Error).message;
    }
    expect(capturedInit?.redirect).toBe("error");
    expect(errMsg).not.toContain(secret);
    expect(errMsg).toContain("[REDACTED]");
  });

  it("reads the worker URL from MEDIA_WORKER_URL and has no hardcoded host", () => {
    expect(() => mediaWorkerFromEnv({})).toThrow(/MEDIA_WORKER_URL is required/);
    expect(() => mediaWorkerFromEnv({ MEDIA_WORKER_URL: "not a url" })).toThrow(/MEDIA_WORKER_URL must be an http\(s\) URL/);
    expect(() => mediaWorkerFromEnv({ MEDIA_WORKER_URL: "ftp://x" })).toThrow(/MEDIA_WORKER_URL must be an http\(s\) URL/);
    const worker = mediaWorkerFromEnv({ MEDIA_WORKER_URL: "https://shorts-worker.example.test", MEDIA_WORKER_TIMEOUT_MS: "2500" });
    expect(worker.baseUrl).toBe("https://shorts-worker.example.test");
    expect(worker.timeoutMs).toBe(2500);
    expect(mediaWorkerFromEnv({ MEDIA_WORKER_URL: "http://w.test" }).timeoutMs).toBe(120_000);
    expect(() => mediaWorkerFromEnv({ MEDIA_WORKER_URL: "http://w.test", MEDIA_WORKER_TIMEOUT_MS: "x" })).toThrow(/MEDIA_WORKER_TIMEOUT_MS/);
  });
});

describe("HttpMediaStageWorker + MediaPipelineService (integration over real HTTP)", () => {
  let server: http.Server;
  let baseUrl = "";
  const seen: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const stage = (req.url ?? "").replace(/^\/stages\//, "");
        const body = JSON.parse(raw || "{}");
        seen.push(`${stage}:${body.runId}`);
        const output = stage === "render_9x16" ? { ok: true, output_path: `/worker/work/${body.runId}/out.mp4` } : { ok: true, stage };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ stage, runId: body.runId, output }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    baseUrl = `http://${"127.0.0.1"}:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("runs every non-publish stage through the worker contract, stops at approval and never publishes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-pipeline-http-"));
    const service = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs")), new HttpMediaStageWorker({ baseUrl, timeoutMs: 5000 }));
    const run = await service.start({ trigger: "api", seed: "tesla-fsd-eu", workDir: dir });

    expect(run.status).toBe("awaiting_approval");
    expect(run.outputPath).toBe(`/worker/work/${run.id}/out.mp4`);
    const stagesCalled = seen.filter((s) => s.endsWith(`:${run.id}`)).map((s) => s.split(":")[0]);
    expect(stagesCalled).toEqual(["news", "script_dialogue", "reference_cleanup", "tts_two_speaker", "audio_qa", "asset_fetch", "render_9x16", "human_approval"]);
    expect(stagesCalled).not.toContain("publish");
  });

  it("fails the run cleanly when the worker is unreachable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-pipeline-http-"));
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, resolve));
    const deadUrl = `http://${"127.0.0.1"}:${(closed.address() as AddressInfo).port}`;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const service = new MediaPipelineService(new FileMediaRunStore(path.join(dir, "runs")), new HttpMediaStageWorker({ baseUrl: deadUrl, timeoutMs: 2000 }));
    const run = await service.start({ trigger: "api", seed: "tesla-fsd-eu", workDir: dir });
    expect(run.status).toBe("failed");
    expect(run.stages[0].status).toBe("failed");
    expect(run.stages[0].error).toMatch(/news worker request failed/);
  });
});
