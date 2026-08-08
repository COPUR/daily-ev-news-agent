import { describe, expect, it, vi } from "vitest";
import type {
  LlmGatewayPort,
  LlmGatewayTaskRequest,
  LlmGatewayTaskResponse,
} from "../src/services/llmGateway/index.js";
import {
  analyzeScrapeFailureWithLlm,
  collectScrapeIssueCodes,
} from "../src/services/scraperAdvisor.js";

function taskResponse(content: string): LlmGatewayTaskResponse {
  return {
    provider: "ollama",
    endpointUrl: "http://host.docker.internal:11434",
    model: "qwen3.5:latest",
    durationMs: 21,
    request: {},
    response: {},
    content,
    reasoning: null,
    task: {
      id: "scraper.diagnostics.v1",
      toolMode: "none",
      allowedToolNames: [],
    },
  };
}

describe("scraper advisor", () => {
  it("classifies connector diagnostics deterministically", () => {
    expect(collectScrapeIssueCodes({
      recordsCount: 0,
      warnings: [
        "source_blocked:https://example.com/news:status:403",
        "robots_audit:list_disallowed:https://example.com/private",
        "published_at_missing:https://example.com/story",
      ],
      errors: ["Could not fetch list page: https://example.com/news"],
    })).toEqual([
      "ACCESS_BLOCKED",
      "LIST_FETCH_FAILED",
      "ROBOTS_DENIED",
      "DATE_MISSING",
      "EMPTY_RESULT",
    ]);
  });

  it("uses a tool-free bounded Qwen task and rejects fabricated evidence codes", async () => {
    const executeTask = vi.fn(async (_request: LlmGatewayTaskRequest) => taskResponse(JSON.stringify({
      action: "review_access",
      diagnosis: "The source denies automated access; keep the current policy boundary and review an official feed.",
      confidence: 1.7,
      issue_codes: ["ACCESS_BLOCKED", "FABRICATED_CODE"],
    })));
    const gateway = { executeTask } as Pick<LlmGatewayPort, "executeTask">;

    const result = await analyzeScrapeFailureWithLlm({
      sourceId: "source-1",
      sourceName: "Example News",
      sourceType: "scrape",
      sourceConfig: {
        listUrls: ["https://example.com/news?token=secret#fragment"],
        articleLinkSelectors: ["article a[href]"],
        scrapeRssFallback: true,
      },
      recordsCount: 0,
      warnings: ["source_blocked:https://example.com/news:status:403"],
      errors: ["Could not fetch list page: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature"],
      consecutiveFailures: 3,
    }, {
      gateway,
      provider: "ollama",
      endpointUrl: "http://host.docker.internal:11434",
      model: "qwen3.5:latest",
      timeoutMs: 60_000,
    });

    expect(executeTask).toHaveBeenCalledTimes(1);
    const request = executeTask.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      provider: "ollama",
      model: "qwen3.5:latest",
      format: "json",
      thinking: false,
      temperature: 0,
      maxTokens: 350,
      task: { id: "scraper.diagnostics.v1", toolMode: "none" },
    });
    expect(JSON.stringify(request?.messages)).not.toContain("token=secret");
    expect(JSON.stringify(request?.messages)).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(JSON.stringify(request?.messages)).toContain("[REDACTED]");

    expect(result).toEqual({
      status: "completed",
      advisory: true,
      action: "review_access",
      diagnosis: "The source denies automated access; keep the current policy boundary and review an official feed.",
      confidence: 1,
      issueCodes: ["ACCESS_BLOCKED", "LIST_FETCH_FAILED", "EMPTY_RESULT"],
      provider: "ollama",
      model: "qwen3.5:latest",
      durationMs: 21,
    });
  });

  it("rejects malformed model output", async () => {
    const gateway = {
      executeTask: vi.fn(async () => taskResponse("not-json")),
    } as Pick<LlmGatewayPort, "executeTask">;

    await expect(analyzeScrapeFailureWithLlm({
      sourceId: "source-2",
      sourceName: "Broken News",
      sourceType: "scrape",
      sourceConfig: {},
      recordsCount: 0,
      warnings: [],
      errors: ["Could not fetch list page"],
      consecutiveFailures: 2,
    }, {
      gateway,
      provider: "ollama",
      model: "qwen3.5:latest",
      timeoutMs: 60_000,
    })).rejects.toThrow("invalid JSON");
  });
});
