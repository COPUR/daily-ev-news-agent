import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { localChatCompletionMock, runHuggingFacePromptMock } = vi.hoisted(() => ({
  localChatCompletionMock: vi.fn(),
  runHuggingFacePromptMock: vi.fn(),
}));

vi.mock("../src/services/localLlm.js", () => ({
  localChatCompletion: localChatCompletionMock,
}));

vi.mock("../src/services/huggingface.js", () => ({
  runHuggingFacePrompt: runHuggingFacePromptMock,
}));

describe("local LLM prompt provider/model switching", () => {
  beforeEach(() => {
    vi.resetModules();
    localChatCompletionMock.mockReset();
    runHuggingFacePromptMock.mockReset();
    process.env.HUGGINGFACE_API_KEY = "hf_test_key";
    process.env.HUGGINGFACE_MODEL_ID = "ytu-ce-cosmos/Turkish-Llama-8b-Instruct-v0.1";
    process.env.LOCAL_LLM_MODEL = "llama3.1:8b";
  });

  async function createTestApp() {
    const router = (await import("../src/routes/localLlm.js")).createLocalLlmRouter();
    const app = express();
    app.use(express.json({ limit: "2mb" }));
    app.use(router);
    return app;
  }

  it("uses local provider path by default with selected local model", async () => {
    localChatCompletionMock.mockResolvedValue({
      endpointUrl: "http://127.0.0.1:11434",
      model: "llama3.1:8b",
      durationMs: 12,
      request: { model: "llama3.1:8b" },
      response: { choices: [{ message: { content: "ok-local" } }] },
      content: "ok-local",
      reasoning: null,
    });

    const app = await createTestApp();
    const res = await request(app).post("/local-llm/prompt").send({
      userPrompt: "test local",
      provider: "local",
      model: "llama3.1:8b",
      store: false,
    });

    expect(res.status).toBe(200);
    expect(res.body?.output?.content).toBe("ok-local");
    expect(localChatCompletionMock).toHaveBeenCalledTimes(1);
    expect(localChatCompletionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "llama3.1:8b",
      }),
    );
    expect(runHuggingFacePromptMock).not.toHaveBeenCalled();
  });

  it("accepts prompt alias for backward compatibility", async () => {
    localChatCompletionMock.mockResolvedValue({
      endpointUrl: "http://127.0.0.1:11434",
      model: "llama3.1:8b",
      durationMs: 9,
      request: { model: "llama3.1:8b" },
      response: { choices: [{ message: { content: "ok-alias" } }] },
      content: "ok-alias",
      reasoning: null,
    });

    const app = await createTestApp();
    const res = await request(app).post("/local-llm/prompt").send({
      prompt: "legacy payload field",
      provider: "local",
      model: "llama3.1:8b",
      store: false,
    });

    expect(res.status).toBe(200);
    expect(res.body?.output?.content).toBe("ok-alias");
    expect(localChatCompletionMock).toHaveBeenCalledTimes(1);
  });

  it("uses huggingface provider path with selected huggingface model", async () => {
    runHuggingFacePromptMock.mockResolvedValue("ok-hf");

    const app = await createTestApp();
    const res = await request(app).post("/local-llm/prompt").send({
      userPrompt: "test hf",
      provider: "huggingface",
      model: "ytu-ce-cosmos/Turkish-Llama-8b-Instruct-v0.1",
      store: false,
    });

    expect(res.status).toBe(200);
    expect(res.body?.output?.content).toBe("ok-hf");
    expect(runHuggingFacePromptMock).toHaveBeenCalledTimes(1);
    expect(runHuggingFacePromptMock).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: "ytu-ce-cosmos/Turkish-Llama-8b-Instruct-v0.1",
      }),
    );
    expect(localChatCompletionMock).not.toHaveBeenCalled();
  });

  it("returns 400 with actionable error when huggingface key is missing", async () => {
    delete process.env.HUGGINGFACE_API_KEY;

    const app = await createTestApp();
    const res = await request(app).post("/local-llm/prompt").send({
      userPrompt: "test hf missing key",
      provider: "huggingface",
      model: "ytu-ce-cosmos/Turkish-Llama-8b-Instruct-v0.1",
      store: false,
    });

    expect(res.status).toBe(400);
    expect(String(res.body?.code || "")).toBe("hf_api_key_missing");
    expect(String(res.body?.detail || "").toLowerCase()).toContain("huggingface_api_key");
    expect(runHuggingFacePromptMock).not.toHaveBeenCalled();
  });

  it("returns 503 with actionable error when local endpoint is unreachable", async () => {
    localChatCompletionMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:11434"));

    const app = await createTestApp();
    const res = await request(app).post("/local-llm/prompt").send({
      userPrompt: "test local unreachable",
      provider: "local",
      model: "llama3.1:8b",
      store: false,
    });

    expect(res.status).toBe(503);
    expect(String(res.body?.code || "")).toBe("local_llm_unreachable");
    expect(String(res.body?.detail || "").toLowerCase()).toContain("unreachable");
    expect(localChatCompletionMock).toHaveBeenCalledTimes(1);
  });
});
