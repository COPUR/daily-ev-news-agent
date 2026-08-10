import { describe, expect, it } from "vitest";
import { resolveOllamaBaseUrl } from "../src/config/llmRuntime.js";

describe("LLM runtime configuration", () => {
  it("preserves an explicitly configured Ollama endpoint", () => {
    expect(resolveOllamaBaseUrl({
      provider: "ollama",
      ollamaBaseUrl: "http://ollama.internal:11434",
      localLlmBaseUrl: "http://127.0.0.1:11434",
    })).toBe("http://ollama.internal:11434");
  });

  it("uses the local model endpoint when Ollama is active and its alias is blank", () => {
    expect(resolveOllamaBaseUrl({
      provider: "ollama",
      ollamaBaseUrl: "",
      localLlmBaseUrl: "http://127.0.0.1:11434",
    })).toBe("http://127.0.0.1:11434");
  });

  it("does not infer an Ollama endpoint for another active provider", () => {
    expect(resolveOllamaBaseUrl({
      provider: "openai",
      ollamaBaseUrl: "",
      localLlmBaseUrl: "http://127.0.0.1:11434",
    })).toBe("");
  });
});
