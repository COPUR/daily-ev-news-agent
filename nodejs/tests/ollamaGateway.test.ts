import axios from "axios";
import { describe, expect, it, vi } from "vitest";
import { LlmGatewayService, createDefaultLlmProviderStrategies } from "../src/services/llmGateway/index.js";

describe("Ollama gateway", () => {
  it("forwards the explicit thinking mode to structured generation", async () => {
    const post = vi.spyOn(axios, "post").mockResolvedValueOnce({
      data: { response: "{\"summary\":\"ok\"}" },
    } as any);
    const service = new LlmGatewayService(createDefaultLlmProviderStrategies());

    const result = await service.runPrompt({
      provider: "ollama",
      endpointUrl: "http://127.0.0.1:11434",
      model: "qwen3.8:latest",
      prompt: "Return a JSON summary of an EV platform update.",
      format: "json",
      thinking: false,
      temperature: 0,
      maxTokens: 500,
      timeoutMs: 1_000,
    });

    expect(post).toHaveBeenCalledWith(
      "http://127.0.0.1:11434/api/generate",
      expect.objectContaining({
        model: "qwen3.8:latest",
        format: "json",
        think: false,
        options: { temperature: 0, num_predict: 500 },
        stream: false,
      }),
      { timeout: 1_000 },
    );
    expect(result.content).toBe("{\"summary\":\"ok\"}");
    post.mockRestore();
  });

  it("enforces JSON and generation limits for dedup chat", async () => {
    const post = vi.spyOn(axios, "post").mockResolvedValueOnce({
      data: { message: { content: "{\"decision\":\"not_duplicate\",\"confidence\":0.9}" } },
    } as any);
    const service = new LlmGatewayService(createDefaultLlmProviderStrategies());

    await service.runChat({
      provider: "ollama",
      endpointUrl: "http://127.0.0.1:11434",
      model: "qwen3.8:latest",
      messages: [{ role: "user", content: "Return a JSON dedup decision." }],
      format: "json",
      thinking: false,
      temperature: 0,
      maxTokens: 260,
      timeoutMs: 1_000,
    });

    expect(post).toHaveBeenCalledWith(
      "http://127.0.0.1:11434/api/chat",
      expect.objectContaining({
        format: "json",
        think: false,
        options: { temperature: 0, num_predict: 260 },
      }),
      { timeout: 1_000 },
    );
    post.mockRestore();
  });

  it("forwards an explicit JSON schema to Ollama structured output", async () => {
    const post = vi.spyOn(axios, "post").mockResolvedValueOnce({
      data: { message: { content: "{\"title\":\"ok\",\"summary\":\"ok\"}" } },
    } as any);
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["title", "summary"],
      properties: { title: { type: "string" }, summary: { type: "string" } },
    };
    const service = new LlmGatewayService(createDefaultLlmProviderStrategies());

    await service.runChat({
      provider: "ollama",
      endpointUrl: "http://127.0.0.1:11434",
      model: "qwen3.8:latest",
      messages: [{ role: "user", content: "Return a structured EV summary." }],
      format: "json",
      jsonSchema: schema,
      thinking: false,
    });

    expect(post).toHaveBeenCalledWith(
      "http://127.0.0.1:11434/api/chat",
      expect.objectContaining({ format: schema, think: false }),
      expect.any(Object),
    );
    post.mockRestore();
  });
});
