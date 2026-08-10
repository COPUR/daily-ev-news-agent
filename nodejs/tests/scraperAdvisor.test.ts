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
      continuityPolicy: {
        preserveSource: true,
        accessCircumventionAllowed: false,
        approvedAlternativesOnly: true,
        allowedChannels: ["official_rss", "official_api", "official_newsletter", "approved_syndication"],
      },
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

  it("coerces source-disable advice into compliant continuity review for access blocks", async () => {
    const executeTask = vi.fn(async () => taskResponse(JSON.stringify({
      action: "disable_source",
      diagnosis: "The endpoint is blocked, so the source should be disabled.",
      confidence: 0.99,
      issue_codes: ["ACCESS_BLOCKED"],
    })));

    const result = await analyzeScrapeFailureWithLlm({
      sourceId: "source-blocked",
      sourceName: "Blocked publisher",
      sourceType: "scrape",
      sourceConfig: {
        listUrls: ["https://example.com/news"],
        rssFallbackUrls: ["https://feeds.example.com/news.xml"],
      },
      recordsCount: 0,
      warnings: ["source_blocked:https://example.com/news:status:403"],
      errors: ["Could not fetch list page: https://example.com/news"],
      consecutiveFailures: 7,
    }, {
      gateway: { executeTask } as Pick<LlmGatewayPort, "executeTask">,
      provider: "ollama",
      model: "qwen3.5:latest",
      timeoutMs: 60_000,
    });

    expect(result.action).toBe("review_official_feed");
    expect(result.continuityPolicy).toEqual({
      preserveSource: true,
      accessCircumventionAllowed: false,
      approvedAlternativesOnly: true,
      allowedChannels: ["official_rss", "official_api", "official_newsletter", "approved_syndication"],
    });
    const systemPrompt = String(executeTask.mock.calls[0]?.[0].messages[0]?.content || "");
    expect(systemPrompt).toContain("operator-approved static VPN or proxy");
    expect(systemPrompt).toContain("Never recommend residential proxies, proxy/IP rotation");
    expect(systemPrompt).toContain("preserve the source definition");
  });
});
