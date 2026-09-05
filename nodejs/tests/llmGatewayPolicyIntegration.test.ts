import { beforeEach, describe, expect, it, vi } from "vitest";
import { LlmGatewayService } from "../src/services/llmGateway/service.js";
import { createDefaultLlmProviderStrategies } from "../src/services/llmGateway/strategies.js";

vi.mock("openai", () => {
  const constructorMock = vi.fn();
  const createMock = vi.fn(async () => ({
    choices: [
      {
        message: {
          content: "{\"headline\":\"Daily EV Brief\"}",
        },
      },
    ],
  }));

  class OpenAI {
    chat = {
      completions: {
        create: createMock,
      },
    };

    constructor(args: any) {
      constructorMock(args);
    }
  }

  return {
    default: OpenAI,
    __mock: { constructorMock, createMock },
  };
});

vi.mock("@anthropic-ai/sdk", () => {
  const constructorMock = vi.fn();
  const createMock = vi.fn(async () => ({
    id: "msg_test",
    model: "claude-sonnet-5",
    role: "assistant",
    type: "message",
    content: [{ type: "text", text: '{"text":"Localized EV analysis"}', citations: null }],
    stop_reason: "end_turn",
  }));

  class Anthropic {
    messages = { create: createMock };

    constructor(args: any) {
      constructorMock(args);
    }
  }

  return {
    default: Anthropic,
    __mock: { constructorMock, createMock },
  };
});

describe("llm gateway policy integration", () => {
  beforeEach(async () => {
    process.env.OPENAI_API_KEY = "test-openai-key";
    const mod = await import("openai");
    (mod as any).__mock.createMock.mockClear();
    (mod as any).__mock.constructorMock.mockClear();
    const anthropic = await import("@anthropic-ai/sdk");
    (anthropic as any).__mock.createMock.mockClear();
    (anthropic as any).__mock.constructorMock.mockClear();
  });

  it("attaches policy audit snapshot on openai prompt calls", async () => {
    const service = new LlmGatewayService(createDefaultLlmProviderStrategies());
    const openai = await import("openai");

    const result = await service.runPrompt({
      provider: "openai",
      prompt: "Summarize top EV battery updates in one paragraph.",
      apiKey: "test-openai-key",
      timeoutMs: 1500,
    });

    expect(result.policyAudit).toBeTruthy();
    expect(result.policyAudit?.decision).toBe("allow");
    expect(result.policyAudit?.prompt.evaluation.allowed).toBe(true);
    expect(result.policyAudit?.response.evaluation.allowed).toBe(true);
    expect((openai as any).__mock.constructorMock).toHaveBeenCalledWith({
      apiKey: "test-openai-key",
      baseURL: "https://api.openai.com/v1",
      timeout: 1_500,
      maxRetries: 0,
    });
  });

  it("blocks requests when policy detects secrets in prompt", async () => {
    const service = new LlmGatewayService(createDefaultLlmProviderStrategies());
    const mod = await import("openai");
    const createMock = (mod as any).__mock.createMock;

    await expect(
      service.runPrompt({
        provider: "openai",
        prompt: "Use this key sk-test1234567890abcdef for generation",
        apiKey: "test-openai-key",
        timeoutMs: 1500,
      }),
    ).rejects.toThrow("policy rejected");

    expect(createMock).not.toHaveBeenCalled();
  });

  it("routes Claude sampling through the Anthropic SDK with the requested token cap", async () => {
    const service = new LlmGatewayService(createDefaultLlmProviderStrategies());
    const anthropic = await import("@anthropic-ai/sdk");
    const createMock = (anthropic as any).__mock.createMock;
    const constructorMock = (anthropic as any).__mock.constructorMock;

    const result = await service.runChat({
      provider: "anthropic",
      apiKey: "test-anthropic-key",
      model: "claude-sonnet-5",
      messages: [
        { role: "system", content: "Return strict JSON." },
        { role: "user", content: "Localize this EV article." },
      ],
      maxTokens: 900,
      format: "json",
      timeoutMs: 1_500,
    });

    expect(result).toMatchObject({
      provider: "anthropic",
      model: "claude-sonnet-5",
      content: '{"text":"Localized EV analysis"}',
    });
    expect(result.policyAudit?.decision).toBe("allow");
    expect(result.endpointUrl).toBe("https://api.anthropic.com");
    expect(constructorMock).toHaveBeenCalledWith({
      apiKey: "test-anthropic-key",
      baseURL: "https://api.anthropic.com",
      timeout: 1_500,
      maxRetries: 0,
    });
    expect(createMock).toHaveBeenCalledWith({
      model: "claude-sonnet-5",
      max_tokens: 900,
      system: "Return strict JSON.",
      messages: [{ role: "user", content: "Localize this EV article." }],
    });
  });

  it("binds xAI calls to the configured official base", async () => {
    const service = new LlmGatewayService(createDefaultLlmProviderStrategies());
    const openai = await import("openai");

    const result = await service.runPrompt({
      provider: "xai",
      endpointUrl: "https://api.x.ai/v1",
      apiKey: "test-xai-key",
      model: "grok-test",
      prompt: "Summarize the EV market update.",
      timeoutMs: 1_500,
    });

    expect(result).toMatchObject({
      provider: "xai",
      endpointUrl: "https://api.x.ai/v1",
      model: "grok-test",
    });
    expect((openai as any).__mock.constructorMock).toHaveBeenCalledWith({
      apiKey: "test-xai-key",
      baseURL: "https://api.x.ai/v1",
      timeout: 1_500,
      maxRetries: 0,
    });
  });

  it.each([
    ["openai", "https://api.openai.attacker.example/v1"],
    ["anthropic", "https://api.anthropic.attacker.example"],
    ["xai", "https://api.x.ai.attacker.example/v1"],
  ] as const)("rejects a caller-selected %s origin before constructing an SDK client", async (provider, endpointUrl) => {
    const service = new LlmGatewayService(createDefaultLlmProviderStrategies());
    const openai = await import("openai");
    const anthropic = await import("@anthropic-ai/sdk");

    await expect(service.runChat({
      provider,
      endpointUrl,
      messages: [{ role: "user", content: "Summarize this EV report." }],
      timeoutMs: 1_500,
    })).rejects.toThrow(/official provider origin/i);

    expect((openai as any).__mock.constructorMock).not.toHaveBeenCalled();
    expect((anthropic as any).__mock.constructorMock).not.toHaveBeenCalled();
  });
});
