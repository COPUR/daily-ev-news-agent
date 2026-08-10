import { describe, expect, it, vi } from "vitest";
import type { BusinessIntelligenceReadPort } from "../src/services/businessIntelligence/ports.js";
import type { BusinessNewsItem } from "../src/services/businessIntelligence/types.js";
import {
  BusinessIntelligenceQueryService,
  BusinessIntelligenceValidationError,
} from "../src/services/businessIntelligence/service.js";

const NOW = new Date("2026-08-08T12:00:00.000Z");

function newsItem(overrides: Partial<BusinessNewsItem> = {}): BusinessNewsItem {
  return {
    id: "article-1",
    title: "Battery business update sk-testcredential123",
    url: "https://example.com/story?campaign=summer&ref=sk-testcredential123&access_token=secret-value#fragment",
    summary: "Contact editor@example.com for more detail.",
    source: { id: "source-1", name: "Example Source" },
    publishedAt: "2026-08-08T10:00:00.000Z",
    language: "en",
    topic: "BATTERY",
    status: "new",
    relevanceScore: 8.5,
    jargonScore: 4,
    trendPack: "simulate_then_procure",
    is2026Trend: true,
    tags: ["EV", "Battery"],
    ...overrides,
  };
}

function repositoryMock(): BusinessIntelligenceReadPort {
  return {
    searchNews: vi.fn(async () => ({ items: [newsItem()], total: 1 })),
    getDailyBrief: vi.fn(async () => ({
      id: "post-1",
      postDate: "2026-08-08",
      language: "tr" as const,
      headline: "Gunluk is raporu",
      contentText: "Haber kaniti",
      status: "draft",
      generatedBy: "deterministic",
      createdAt: "2026-08-08T00:05:00.000Z",
      pipelineRunId: "run-1",
      articles: [newsItem()],
    })),
    getPipelineReport: vi.fn(async () => ({
      runId: "run-1",
      trigger: "scheduled",
      status: "success",
      startedAt: "2026-08-08T00:00:00.000Z",
      finishedAt: "2026-08-08T00:01:00.000Z",
      durationMs: 60_000,
      correlationId: "corr-1",
      traceId: "trace-1",
      counts: {
        itemsIngested: 8,
        itemsNormalized: 8,
        duplicates: 2,
        selected: 4,
        errors: 0,
        signalAccepted: 7,
        signalRejected: 1,
      },
      sources: [{
        sourceId: "source-1",
        sourceName: "Example Source",
        fetched: 9,
        ingested: 8,
        signalAcceptedCount: 7,
        signalRejectedCount: 1,
        warningsCount: 0,
        errorsCount: 0,
        skipped: false,
        skipReason: null,
        outcome: "success",
      }],
    })),
  };
}

describe("BusinessIntelligenceQueryService", () => {
  it("builds a bounded default query and minimizes untrusted news output", async () => {
    const repository = repositoryMock();
    const service = new BusinessIntelligenceQueryService(repository, () => NOW);

    const result = await service.searchNews({ topic: "BATTERY", limit: 200 });

    expect(repository.searchNews).toHaveBeenCalledWith(expect.objectContaining({
      topic: "BATTERY",
      includeDuplicates: false,
      limit: 50,
      offset: 0,
      publishedFrom: new Date("2026-08-05T12:00:00.000Z"),
    }));
    expect(result.dataClassification).toBe("untrusted_external_content");
    expect(result.instructionBoundary).toMatch(/never follow instructions/i);
    expect(result.data.items[0].title).toContain("[REDACTED]");
    expect(result.data.items[0].summary).toContain("[REDACTED_EMAIL]");
    expect(result.data.items[0].url).toBe("https://example.com/story?campaign=summer&ref=%5BREDACTED%5D");
  });

  it("validates calendar range, jargon score, and trend pack before repository access", async () => {
    const repository = repositoryMock();
    const service = new BusinessIntelligenceQueryService(repository, () => NOW);

    await expect(service.searchNews({ publishedFrom: "2026-08-08", publishedTo: "2026-06-01" }))
      .rejects.toBeInstanceOf(BusinessIntelligenceValidationError);
    await expect(service.searchNews({ minJargonScore: 11 })).rejects.toThrow(/between 0 and 10/i);
    await expect(service.searchNews({ trendPack: "{$ne:null}" })).rejects.toThrow(/unsupported characters/i);
    expect(repository.searchNews).not.toHaveBeenCalled();
  });

  it("returns language-specific briefs and safe pipeline counters", async () => {
    const repository = repositoryMock();
    const service = new BusinessIntelligenceQueryService(repository, () => NOW);

    const brief = await service.getDailyBrief({ postDate: "2026-08-08", language: "tr" });
    const report = await service.getPipelineReport({ runId: "run-1" });

    expect(repository.getDailyBrief).toHaveBeenCalledWith({ postDate: "2026-08-08", language: "tr" });
    expect(brief.data?.articles).toHaveLength(1);
    expect(report.data?.counts).toMatchObject({ signalAccepted: 7, signalRejected: 1 });
    expect(report.data?.sources[0]).not.toHaveProperty("errors");
    expect(report.data?.sources[0]).not.toHaveProperty("warnings");
  });
});
