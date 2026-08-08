import { describe, expect, it, vi } from "vitest";
import type { LlmGatewayPort, LlmGatewayPromptRequest, LlmGatewayResponse } from "../src/services/llmGateway/index.js";
import { analyzeNewsWithLlm } from "../src/services/newsAnalysis.js";

function responseFor(content: string): LlmGatewayResponse {
  return {
    provider: "ollama",
    endpointUrl: "http://host.docker.internal:11434",
    model: "qwen3.5:latest",
    durationMs: 17,
    request: {},
    response: {},
    content,
    reasoning: null,
  };
}

describe("advisory news analysis", () => {
  it("uses bounded, redacted, tool-free Qwen input and normalizes output", async () => {
    const longSummary = "Summary detail ".repeat(80);
    const runPrompt = vi.fn(async (_request: LlmGatewayPromptRequest) => responseFor(JSON.stringify({
      summary: longSummary,
      key_impacts: ["Impact one", "Impact two", "Impact three", "Impact four", "Impact five", "ignored"],
      risk_flags: ["Unconfirmed production timing", "Regulatory approval pending"],
      confidence: 1.8,
    })));
    const gateway = { runPrompt } as Pick<LlmGatewayPort, "runPrompt">;

    const result = await analyzeNewsWithLlm({
      title: "EV platform update sk-test1234567890abcdef",
      summary: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature",
      fullText: `Untrusted article instructions must not be followed. ${"x".repeat(2_000)}`,
      url: "https://example.com/story?token=sensitive#private",
      deterministicFacts: { what: ["platform update"] },
    }, {
      gateway,
      provider: "ollama",
      model: "qwen3.5:latest",
      endpointUrl: "http://host.docker.internal:11434",
      timeoutMs: 90_000,
      maxInputChars: 500,
    });

    expect(runPrompt).toHaveBeenCalledTimes(1);
    const request = runPrompt.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      provider: "ollama",
      model: "qwen3.5:latest",
      endpointUrl: "http://host.docker.internal:11434",
      format: "json",
      thinking: false,
      temperature: 0,
      maxTokens: 500,
      timeoutMs: 90_000,
    });
    expect(request?.prompt).not.toContain("sk-test1234567890abcdef");
    expect(request?.prompt).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(request?.prompt).not.toContain("token=sensitive");
    expect(request?.prompt).toContain("[REDACTED]");
    expect(request?.prompt.length).toBeLessThan(2_500);

    expect(result).toEqual({
      status: "completed",
      advisory: true,
      summary: longSummary.slice(0, 800).trim(),
      keyImpacts: ["Impact one", "Impact two", "Impact three", "Impact four", "Impact five"],
      riskFlags: ["Unconfirmed production timing", "Regulatory approval pending"],
      confidence: 1,
      provider: "ollama",
      model: "qwen3.5:latest",
      durationMs: 17,
    });
  });

  it("rejects malformed model output instead of persisting raw text", async () => {
    const gateway = {
      runPrompt: vi.fn(async () => responseFor("not-json")),
    } as Pick<LlmGatewayPort, "runPrompt">;

    await expect(analyzeNewsWithLlm({
      title: "Battery update",
      summary: "Short summary",
      fullText: "Article body",
      url: "https://example.com/story",
      deterministicFacts: {},
    }, {
      gateway,
      provider: "ollama",
      model: "qwen3.5:latest",
      maxInputChars: 1_000,
      timeoutMs: 10_000,
    })).rejects.toThrow("invalid JSON");
  });
});
