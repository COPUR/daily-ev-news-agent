import { describe, expect, it, vi } from "vitest";
import type { LlmProviderStrategyPort } from "../src/services/llmGateway/index.js";
import {
  LLM_GATEWAY_MAX_INPUT_CHARACTERS,
  LLM_GATEWAY_MAX_OUTPUT_TOKENS,
  LlmGatewayService,
  buildSingleTurnPrompt,
} from "../src/services/llmGateway/index.js";

function createStrategy(provider: LlmProviderStrategyPort["provider"]) {
  return {
    provider,
    runPrompt: vi.fn(async (args) => ({
      provider,
      endpointUrl: null,
      model: args.model || `${provider}-model`,
      durationMs: 1,
      request: args,
      response: { ok: true },
      content: `${provider}:prompt`,
      reasoning: null,
    })),
    runChat: vi.fn(async (args) => ({
      provider,
      endpointUrl: null,
      model: args.model || `${provider}-model`,
      durationMs: 1,
      request: args,
      response: { ok: true },
      content: `${provider}:chat`,
      reasoning: null,
    })),
  } satisfies LlmProviderStrategyPort;
}

describe("LlmGatewayService", () => {
  it("dispatches prompt requests to provider strategy", async () => {
    const openai = createStrategy("openai");
    const service = new LlmGatewayService([openai]);

    const result = await service.runPrompt({
      provider: "openai",
      prompt: "hello",
      model: "gpt-test",
    });

    expect(openai.runPrompt).toHaveBeenCalledTimes(1);
    expect(openai.runPrompt).toHaveBeenCalledWith({
      provider: "openai",
      prompt: "hello",
      model: "gpt-test",
      maxTokens: LLM_GATEWAY_MAX_OUTPUT_TOKENS,
    });
    expect(result.provider).toBe("openai");
    expect(result.content).toBe("openai:prompt");
  });

  it("dispatches chat requests to provider strategy", async () => {
    const local = createStrategy("local");
    const service = new LlmGatewayService([local]);

    const result = await service.runChat({
      provider: "local",
      messages: [{ role: "user", content: "ping" }],
    });

    expect(local.runChat).toHaveBeenCalledTimes(1);
    expect(local.runChat).toHaveBeenCalledWith(expect.objectContaining({
      maxTokens: LLM_GATEWAY_MAX_OUTPUT_TOKENS,
    }));
    expect(result.provider).toBe("local");
    expect(result.content).toBe("local:chat");
  });

  it("fails fast for unsupported provider", async () => {
    const service = new LlmGatewayService([createStrategy("huggingface")]);
    await expect(
      service.runPrompt({
        provider: "openai",
        prompt: "x",
      }),
    ).rejects.toThrow(/unsupported llm provider/i);
  });

  it("allows a named task only when it explicitly declares no tools", async () => {
    const local = createStrategy("local");
    const service = new LlmGatewayService([local]);

    const response = await service.executeTask({
      provider: "local",
      task: { id: "editorial.recommendation.v1", toolMode: "none" },
      messages: [{ role: "user", content: "Create a safe editorial recommendation." }],
    });

    expect(response.task).toEqual({
      id: "editorial.recommendation.v1",
      toolMode: "none",
      allowedToolNames: [],
    });
  });

  it("rejects future tool use until an audited tool adapter exists", async () => {
    const local = createStrategy("local");
    const service = new LlmGatewayService([local]);

    await expect(service.executeTask({
      provider: "local",
      task: { id: "editorial.recommendation.v1", toolMode: "named-allowlist", allowedToolNames: ["publish.post"] },
      messages: [{ role: "user", content: "Publish this." }],
    })).rejects.toThrow("tool execution is not enabled");
  });

  it("rejects output budgets above 900 before provider dispatch", async () => {
    const local = createStrategy("local");
    const service = new LlmGatewayService([local]);

    await expect(service.runChat({
      provider: "local",
      messages: [{ role: "user", content: "bounded request" }],
      maxTokens: LLM_GATEWAY_MAX_OUTPUT_TOKENS + 1,
    })).rejects.toThrow(/between 1 and 900/);
    expect(local.runChat).not.toHaveBeenCalled();
  });

  it("rejects oversized input and non-public image URLs before provider dispatch", async () => {
    const openai = createStrategy("openai");
    const service = new LlmGatewayService([openai]);

    await expect(service.runPrompt({
      provider: "openai",
      prompt: "x".repeat(LLM_GATEWAY_MAX_INPUT_CHARACTERS + 1),
    })).rejects.toThrow(/exceeds/);
    await expect(service.runChat({
      provider: "openai",
      messages: [{
        role: "user",
        content: [{ type: "image_url", image_url: { url: "http://127.0.0.1/private.png" } }],
      }],
    })).rejects.toThrow(/public HTTPS hostname/);
    expect(openai.runPrompt).not.toHaveBeenCalled();
    expect(openai.runChat).not.toHaveBeenCalled();
  });

  it("fails closed instead of queueing beyond the global concurrency ceiling", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const strategy = createStrategy("local");
    strategy.runChat.mockImplementation(async (args) => {
      await pending;
      return {
        provider: "local",
        endpointUrl: null,
        model: args.model || "local-model",
        durationMs: 1,
        request: args,
        response: { ok: true },
        content: "done",
        reasoning: null,
      };
    });
    const service = new LlmGatewayService([strategy]);
    const active = Array.from({ length: 8 }, () => service.runChat({
      provider: "local",
      messages: [{ role: "user", content: "work" }],
    }));

    await expect(service.runChat({
      provider: "local",
      messages: [{ role: "user", content: "overflow" }],
    })).rejects.toThrow(/concurrency capacity/);
    release();
    await expect(Promise.all(active)).resolves.toHaveLength(8);
  });
});

describe("buildSingleTurnPrompt", () => {
  it("converts role-based chat messages into deterministic single prompt", () => {
    const prompt = buildSingleTurnPrompt([
      { role: "system", content: "Context block" },
      { role: "user", content: "Translate this" },
    ]);
    expect(prompt).toBe("SYSTEM:\nContext block\n\nUSER:\nTranslate this");
  });

  it("renders multimodal messages safely for policy evaluation", () => {
    const prompt = buildSingleTurnPrompt([
      {
        role: "user",
        content: [
          { type: "text", text: "Describe only visible facts" },
          { type: "image_url", image_url: { url: "https://cdn.example.com/ev.jpg" } },
        ],
      },
    ]);
    expect(prompt).toContain("Describe only visible facts");
    expect(prompt).toContain("[validated image: https://cdn.example.com/ev.jpg]");
  });
});
