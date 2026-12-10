import { describe, expect, it } from "vitest";
import { loadMediaPipelineConfig } from "../src/config/env.js";

describe("media pipeline config (single loader in src/config/env.ts)", () => {
  it("fails fast when the required MEDIA_WORKER_URL is missing", () => {
    expect(() => loadMediaPipelineConfig({})).toThrow(/MEDIA_WORKER_URL is required/);
    expect(() => loadMediaPipelineConfig({ MEDIA_WORKER_URL: "   " })).toThrow(/MEDIA_WORKER_URL is required/);
  });

  it("validates the worker URL, rejects userinfo credentials, timeout and bind port", () => {
    expect(() => loadMediaPipelineConfig({ MEDIA_WORKER_URL: "ftp://x" })).toThrow(/MEDIA_WORKER_URL must be an http\(s\) URL/);
    expect(() => loadMediaPipelineConfig({ MEDIA_WORKER_URL: "https://user:cred@worker.internal.local" })).toThrow(/credentials/i);
    expect(() => loadMediaPipelineConfig({ MEDIA_WORKER_URL: "http://w.test", MEDIA_PIPELINE_PORT: "70000" })).toThrow(/MEDIA_PIPELINE_PORT/);
    expect(() => loadMediaPipelineConfig({ MEDIA_WORKER_URL: "http://w.test", MEDIA_WORKER_TIMEOUT_MS: "0" })).toThrow(/MEDIA_WORKER_TIMEOUT_MS/);
  });

  it("applies documented defaults and env overrides", () => {
    const defaults = loadMediaPipelineConfig({ MEDIA_WORKER_URL: "http://w.test/" });
    expect(defaults.workerUrl).toBe("http://w.test");
    expect(defaults.workerTimeoutMs).toBe(120_000);
    expect(defaults.apiHost).toBe("127.0.0.1");
    expect(defaults.apiPort).toBe(8010);
    expect(defaults.workRoot).toMatch(/\.runtime\/media-pipeline$/);
    const custom = loadMediaPipelineConfig({
      MEDIA_WORKER_URL: "https://shorts.example.test",
      MEDIA_WORKER_TIMEOUT_MS: "2500",
      MEDIA_PIPELINE_HOST: "0.0.0.0",
      MEDIA_PIPELINE_PORT: "9011",
      MEDIA_PIPELINE_WORK: "/srv/media",
    });
    expect(custom).toEqual({ workerUrl: "https://shorts.example.test", workerTimeoutMs: 2500, apiHost: "0.0.0.0", apiPort: 9011, workRoot: "/srv/media" });
  });
});
