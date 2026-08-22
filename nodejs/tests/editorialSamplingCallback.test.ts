import { describe, expect, it, vi } from "vitest";
import {
  createEditorialSamplingCallback,
  EDITORIAL_SAMPLING_CLIENT_MAX_TOKENS,
  resolveEditorialSamplingClientConfig,
} from "../src/mcpClient/editorialSamplingCallback.js";
import type { LlmGatewayPort } from "../src/services/llmGateway/ports.js";

function gateway() {
  return {
    runPrompt: vi.fn(),
    executeTask: vi.fn(),
    runChat: vi.fn(async () => ({
      provider: "ollama" as const,
      endpointUrl: "http://127.0.0.1:11434",
      model: "qwen3.8:latest",
      durationMs: 12,
      request: {},
      response: {},
      content: '{"text":"Yerelleştirilmiş haber"}',
      reasoning: null,
    })),
  } satisfies LlmGatewayPort;
}

describe("editorial MCP sampling client callback", () => {
  it("routes text-only sampling through the selected gateway provider with a hard 900-token cap", async () => {
    const llm = gateway();
    const callback = createEditorialSamplingCallback(llm, {
      provider: "ollama",
      model: "qwen3.8:latest",
      endpointUrl: "http://127.0.0.1:11434",
      timeoutMs: 30_000,
    });

    const result = await callback({
      messages: [{ role: "user", content: { type: "text", text: "Localize this EV news." } }],
      systemPrompt: "Return strict JSON.",
      includeContext: "none",
      maxTokens: 1_500,
      temperature: 0.2,
      metadata: { workflow: "daily-ev-news-localization", outputFormat: "json" },
    });

    expect(result).toMatchObject({
      role: "assistant",
      model: "qwen3.8:latest",
      content: { type: "text", text: '{"text":"Yerelleştirilmiş haber"}' },
    });
    expect(llm.runChat).toHaveBeenCalledWith(expect.objectContaining({
      provider: "ollama",
      model: "qwen3.8:latest",
      maxTokens: EDITORIAL_SAMPLING_CLIENT_MAX_TOKENS,
      format: "json",
      thinking: false,
      messages: [
        { role: "system", content: "Return strict JSON." },
        { role: "user", content: "Localize this EV news." },
      ],
    }));
  });

  it("fails closed on non-text content, tools, or automatic MCP context inclusion", async () => {
    const callback = createEditorialSamplingCallback(gateway(), {
      provider: "ollama",
      model: "qwen3.8:latest",
      timeoutMs: 30_000,
    });

    await expect(callback({
      messages: [{
        role: "user",
        content: { type: "image", data: "AA==", mimeType: "image/png" },
      }],
      maxTokens: 900,
    })).rejects.toThrow(/text-only/i);

    await expect(callback({
      messages: [{ role: "user", content: { type: "text", text: "test" } }],
      tools: [{ name: "unsafe", description: "Must remain unavailable", inputSchema: { type: "object" } }],
      maxTokens: 900,
    })).rejects.toThrow(/tool use/i);

    await expect(callback({
      messages: [{ role: "user", content: { type: "text", text: "test" } }],
      includeContext: "allServers",
      maxTokens: 900,
    })).rejects.toThrow(/context inclusion/i);
  });

  it("defaults the client-side model route to Ollama qwen3.8", () => {
    expect(resolveEditorialSamplingClientConfig({})).toMatchObject({
      provider: "ollama",
      model: "qwen3.8:latest",
      timeoutMs: 300_000,
    });
    expect(resolveEditorialSamplingClientConfig({
      EDITORIAL_SAMPLING_PROVIDER: "anthropic",
    })).toMatchObject({
      provider: "anthropic",
      model: "claude-sonnet-5",
    });
    expect(resolveEditorialSamplingClientConfig({
      EDITORIAL_SAMPLING_PROVIDER: "ollama",
      OLLAMA_MODEL: "qwen3.8:custom",
    })).toMatchObject({
      provider: "ollama",
      model: "qwen3.8:custom",
    });
  });
});
