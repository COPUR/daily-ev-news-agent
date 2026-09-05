import { describe, expect, it, vi } from "vitest";
import {
  ExternalHealthProbeCoordinator,
  ExternalHealthProbeRateLimitError,
  externalProbeErrorCode,
  runExternalHealthProbes,
  type ExternalHealthProbeConfig,
} from "../src/services/health/externalProbes.js";

const baseConfig: ExternalHealthProbeConfig = {
  llmProvider: "none",
  userAgent: "HealthProbeTests/1.0",
  xaiBaseUrl: "https://api.x.ai/v1",
  localLlmBaseUrl: "",
  ollamaBaseUrl: "",
};

describe("external health probes", () => {
  it("coalesces concurrent executions and serves a bounded cache", async () => {
    let now = 1_000;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const execute = vi.fn(async () => {
      await blocked;
      return ["ok"];
    });
    const coordinator = new ExternalHealthProbeCoordinator<string[]>(30_000, 10_000, () => now);

    const first = coordinator.run(execute);
    const second = coordinator.run(execute);
    release();

    await expect(first).resolves.toEqual({ value: ["ok"], source: "fresh" });
    await expect(second).resolves.toEqual({ value: ["ok"], source: "shared" });
    await expect(coordinator.run(execute)).resolves.toEqual({ value: ["ok"], source: "cache" });
    expect(execute).toHaveBeenCalledOnce();

    now += 31_000;
    await expect(coordinator.run(async () => ["new"])).resolves.toEqual({ value: ["new"], source: "fresh" });
  });

  it("fails closed during the retry cooldown after an unexpected suite failure", async () => {
    const coordinator = new ExternalHealthProbeCoordinator<string[]>(30_000, 10_000, () => 1_000);
    await expect(coordinator.run(async () => { throw new Error("secret upstream detail"); })).rejects.toThrow();
    await expect(coordinator.run(async () => ["should-not-run"]))
      .rejects.toBeInstanceOf(ExternalHealthProbeRateLimitError);
    expect(externalProbeErrorCode(new Error("secret upstream detail"))).toBe("probe_failed");
  });

  it("rejects a non-official configured xAI origin before a credentialed request", async () => {
    const publicTextGetter = vi.fn();
    const key = "xai-secret-that-must-not-leak";
    const checks = await runExternalHealthProbes({
      ...baseConfig,
      llmProvider: "xai",
      xaiApiKey: key,
      xaiBaseUrl: "https://169.254.169.254/v1",
    }, 2_000, { publicTextGetter });

    const xai = checks.find((check) => check.id === "llm.xai");
    expect(xai).toMatchObject({
      status: "fail",
      details: { errorCode: "endpoint_policy_rejected" },
    });
    expect(publicTextGetter).not.toHaveBeenCalled();
    expect(JSON.stringify(checks)).not.toContain(key);
    expect(JSON.stringify(checks)).not.toContain("169.254.169.254");
  });

  it("uses the pinned no-proxy/no-redirect policy for a configured private local endpoint", async () => {
    const localJsonGetter = vi.fn(async (_url: string, _config: unknown) => ({
      status: 200,
      data: { data: [{ id: "model-a" }] },
    }));
    const key = "local-secret-that-must-not-leak";
    const checks = await runExternalHealthProbes({
      ...baseConfig,
      llmProvider: "local",
      localLlmBaseUrl: "http://192.168.3.52:1234",
      localLlmApiKey: key,
    }, 2_000, { localJsonGetter });

    expect(localJsonGetter).toHaveBeenCalledOnce();
    const [url, requestConfig] = localJsonGetter.mock.calls[0];
    expect(url).toBe("http://192.168.3.52:1234/v1/models");
    expect(requestConfig).toMatchObject({
      timeout: 2_000,
      maxRedirects: 0,
      maxContentLength: 512_000,
      maxBodyLength: 512_000,
      proxy: false,
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(requestConfig.httpAgent).toBeDefined();
    expect(checks.find((check) => check.id === "llm.local")).toMatchObject({ status: "ok" });
    expect(JSON.stringify(checks)).not.toContain(key);
    expect(JSON.stringify(checks)).not.toContain("192.168.3.52");
  });

  it("blocks metadata destinations for configured local probes without sending a key", async () => {
    const localJsonGetter = vi.fn();
    const checks = await runExternalHealthProbes({
      ...baseConfig,
      llmProvider: "local",
      localLlmBaseUrl: "http://169.254.169.254/latest/meta-data",
      localLlmApiKey: "do-not-send",
    }, 2_000, { localJsonGetter });

    expect(localJsonGetter).not.toHaveBeenCalled();
    expect(checks.find((check) => check.id === "llm.local")).toMatchObject({
      status: "fail",
      details: { errorCode: "endpoint_policy_rejected" },
    });
  });

  it("passes fixed hosted-provider calls to the bounded public HTTP client", async () => {
    const publicTextGetter = vi.fn(async () => ({
      requestedUrl: "https://api.openai.com/v1/models",
      finalUrl: "https://api.openai.com/v1/models",
      statusCode: 200,
      body: JSON.stringify({ data: [] }),
      contentType: "application/json",
    }));
    const checks = await runExternalHealthProbes({
      ...baseConfig,
      llmProvider: "openai",
      openAiApiKey: "server-openai-key",
    }, 3_000, { publicTextGetter });

    expect(publicTextGetter).toHaveBeenCalledOnce();
    expect(publicTextGetter).toHaveBeenCalledWith(expect.objectContaining({
      url: "https://api.openai.com/v1/models",
      timeoutMs: 3_000,
      maxRedirects: 0,
      maxBytes: 512_000,
      headers: expect.objectContaining({
        Authorization: "Bearer server-openai-key",
        "User-Agent": "HealthProbeTests/1.0",
      }),
    }));
    expect(checks.find((check) => check.id === "llm.openai")).toMatchObject({ status: "ok" });
    expect(JSON.stringify(checks)).not.toContain("server-openai-key");
  });
});
