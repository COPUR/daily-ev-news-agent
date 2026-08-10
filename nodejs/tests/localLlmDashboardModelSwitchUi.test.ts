import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("Local LLM dashboard provider/model switch UI", () => {
  it("renders provider and model dropdown controls for prompt sending", () => {
    const file = path.resolve(process.cwd(), "public", "dashboard", "index.html");
    const html = fs.readFileSync(file, "utf-8");

    expect(html).toContain('id="localLlmProviderSelect"');
    expect(html).toContain('id="localLlmModelSelect"');
    expect(html).toContain('value="local"');
    expect(html).toContain('value="huggingface"');
    expect(html).toContain('value="ytu-ce-cosmos/Turkish-Gemma-9b-T1"');
    expect(html).toContain('data-provider="local"');
    expect(html).toContain('data-provider="huggingface"');
    expect(html).toContain('value="qwen3.5:latest"');
    expect(html).toContain('value="llama3.1:8b"');
    expect(html).toContain('value="ytu-ce-cosmos/Turkish-Llama-8b-Instruct-v0.1"');
    expect(html).toContain('data-tab="llm-editor"');
    expect(html).toContain('id="tab-llm-editor"');
    expect(html).toContain('id="llmEditorSourceInput"');
    expect(html).toContain('id="llmEditorChunkPreview"');
    expect(html).toContain('id="llmEditorApplyToLocalBtn"');
    expect(html).toContain('id="localLlmCreateSessionBtn"');
    expect(html).toContain("Start Chat With Prompt");
  });

  it("keeps slow local inference observable and persists prompt runs", () => {
    const file = path.resolve(process.cwd(), "public", "dashboard", "app.js");
    const source = fs.readFileSync(file, "utf-8");

    expect(source).toContain("const LOCAL_LLM_REQUEST_TIMEOUT_MS = 10 * 60 * 1000");
    expect(source).toContain("timeoutMs: LOCAL_LLM_REQUEST_TIMEOUT_MS");
    expect(source).toContain("store: true");
    expect(source).toContain("startLocalLlmProgress");
    expect(source).toContain("completion?.output?.content");
  });

  it("reads current and legacy extracted-facts response shapes", () => {
    const file = path.resolve(process.cwd(), "public", "dashboard", "app.js");
    const source = fs.readFileSync(file, "utf-8");

    expect(source).toContain("article?.extractedFacts ?? article?.extractedFactsJson");
    expect(source).toContain("data-extract-article-facts");
    expect(source).toContain("Facts have not been extracted for this article.");
  });
});
