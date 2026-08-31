import { afterEach, describe, expect, it, vi } from "vitest";

import { ArticleStatus, Topic, type ArticleRecord } from "../src/domain/persistence.js";
import { env } from "../src/config/env.js";

const { runPrompt } = vi.hoisted(() => ({ runPrompt: vi.fn() }));

vi.mock("../src/services/llmGateway/index.js", () => ({
  llmGatewayService: { runPrompt },
}));

import { generateDailyPost } from "../src/services/postGeneration.js";

const originalProvider = env.LLM_PROVIDER;

function article(): ArticleRecord {
  const now = new Date("2026-08-10T06:00:00.000Z");
  return {
    id: "000000000000000000000001",
    sourceId: "000000000000000000000002",
    rawItemId: null,
    title: "Battery factory expands",
    url: "https://example.com/battery",
    normalizedUrl: "https://example.com/battery",
    canonicalDomain: "example.com",
    publishedAt: now,
    author: null,
    summary: "A battery factory expands.",
    fullText: "A battery factory expands.",
    language: "en",
    tags: [],
    entities: {},
    topic: Topic.BATTERY,
    sentiment: null,
    simhashValue: null,
    contentFingerprint: null,
    embedding: null,
    status: ArticleStatus.new,
    clusterId: null,
    relevanceScore: null,
    signals: null,
    jargonScore: null,
    trendPack: null,
    is2026Trend: false,
    extractedFacts: {},
    createdAt: now,
    updatedAt: now,
  };
}

afterEach(() => {
  env.LLM_PROVIDER = originalProvider;
  runPrompt.mockReset();
});

describe("daily post generation fallback observability", () => {
  it("routes the configured local provider through the governed gateway", async () => {
    env.LLM_PROVIDER = "local";
    runPrompt.mockResolvedValueOnce({
      provider: "local",
      endpointUrl: "http://127.0.0.1:1234/v1",
      model: "qwen3.8-27b-uncensored",
      durationMs: 12,
      request: {},
      response: {},
      content: JSON.stringify({
        headline: "Battery factory expands",
        content_markdown: "Battery capacity is expanding. [C1]",
        content_text: "Battery capacity is expanding. [C1]",
      }),
      reasoning: null,
    });

    const result = await generateDailyPost([article()], "en");

    expect(runPrompt).toHaveBeenCalledWith(expect.objectContaining({ provider: "local" }));
    expect(result.provider).toBe("local");
  });

  it("records a stable reason when no model provider is configured", async () => {
    env.LLM_PROVIDER = "none";

    const result = await generateDailyPost([article()], "en");

    expect(result.provider).toBe("rule-based");
    expect(result.promptSnapshot).toMatchObject({
      mode: "fallback",
      fallback_reason: "provider_not_configured",
      requested_provider: "none",
    });
  });

  it("does not persist provider exception text in the fallback metadata", async () => {
    env.LLM_PROVIDER = "ollama";
    runPrompt.mockRejectedValueOnce(new Error("connect ECONNREFUSED secret-host:11434"));

    const result = await generateDailyPost([article()], "en");

    expect(result.promptSnapshot).toMatchObject({
      fallback_reason: "provider_request_failed",
      requested_provider: "ollama",
    });
    expect(JSON.stringify(result.promptSnapshot)).not.toContain("secret-host");
  });
});
