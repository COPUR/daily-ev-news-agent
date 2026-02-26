import { beforeEach, describe, expect, it, vi } from "vitest";
import { LlmGatewayService } from "../src/services/llmGateway/service.js";
import { createDefaultLlmProviderStrategies } from "../src/services/llmGateway/strategies.js";

vi.mock("openai", () => {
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

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    constructor(_args: any) {}
  }

  return {
    default: OpenAI,
    __mock: { createMock },
  };
});

describe("llm gateway policy integration", () => {
  beforeEach(async () => {
    process.env.OPENAI_API_KEY = "test-openai-key";
    const mod = await import("openai");
    (mod as any).__mock.createMock.mockClear();
  });

  it("attaches policy audit snapshot on openai prompt calls", async () => {
    const service = new LlmGatewayService(createDefaultLlmProviderStrategies());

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
});
