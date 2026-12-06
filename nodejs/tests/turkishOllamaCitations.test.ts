import { spawn } from "node:child_process";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

function waitForServerReady(proc: ReturnType<typeof spawn>, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("mock-local-llm startup timeout")), timeoutMs);
    proc.stdout?.on("data", (chunk) => {
      if (String(chunk).includes("listening on")) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("Turkish newsletter conversion citation preservation against local Ollama gateway", () => {
  const port = 18981;
  let mockProc: ReturnType<typeof spawn> | null = null;

  beforeAll(async () => {
    mockProc = spawn(process.execPath, [path.resolve("scripts/mock-local-llm.mjs")], {
      env: { ...process.env, MOCK_LLM_HOST: "127.0.0.1", MOCK_LLM_PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForServerReady(mockProc);
  });

  afterAll(() => {
    mockProc?.kill("SIGTERM");
  });

  it("returns valid citation-preserving JSON for Turkish newsletter refine requests", async () => {
    const prompt = [
      "Convert this English EV newsletter to Turkish.",
      "Output strict JSON with keys headline, content_markdown, content_text.",
      "Source articles:",
      "[A1] Tesla FSD update (https://example.test/1)",
      "[A2] BYD solid-state battery trial (https://example.test/2)",
    ].join("\n");

    const response = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "local-model",
        format: "json",
        messages: [{ role: "user", content: prompt }],
      }),
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    const parsed = JSON.parse(body.message.content);
    expect(typeof parsed.headline).toBe("string");
    expect(parsed.content_markdown).toContain("[A1]");
    expect(parsed.content_markdown).toContain("[A2]");
    expect(parsed.content_text).toContain("[A1]");
    expect(parsed.content_text).toContain("[A2]");
  });
});
