import { describe, expect, it, vi } from "vitest";
import { runIngestionApplication } from "../src/services/ingestion/application.js";
import type {
  IngestionLoggerPort,
  IngestionPersistencePort,
  IngestionScrapeAdvisorPort,
} from "../src/services/ingestion/ports.js";

function harness() {
  const updatedConfigs: Record<string, unknown>[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const persistence: IngestionPersistencePort = {
    async listEnabledSources() {
      return [{
        id: "source-1",
        name: "Example News",
        sourceType: "scrape",
        pollingMinutes: 60,
        lastFetchedAt: null,
        consecutiveFailures: 1,
        config: {
          listUrls: ["https://example.com/news"],
          articleLinkSelectors: ["article a[href]"],
        },
      }];
    },
    async appendRawItem() {
      return { id: "unused", created: false };
    },
    async updateSourceConfig(_sourceId, nextConfig) {
      updatedConfigs.push(nextConfig);
    },
    async recordSourceAttempt() {},
  };
  const logger: IngestionLoggerPort = {
    async logStep(entry) {
      logs.push(entry as unknown as Record<string, unknown>);
    },
  };
  return { persistence, logger, updatedConfigs, logs };
}

describe("ingestion scraper advisor integration", () => {
  it("records advisory evidence without mutating source configuration", async () => {
    const state = harness();
    const advise = vi.fn(async () => ({
      status: "completed" as const,
      advisory: true as const,
      action: "review_access" as const,
      diagnosis: "Review official feed access.",
      confidence: 0.92,
      issueCodes: ["ACCESS_BLOCKED" as const],
      provider: "ollama",
      model: "qwen3.8:latest",
      durationMs: 10,
    }));
    const scrapeAdvisor: IngestionScrapeAdvisorPort = { advise };

    const result = await runIngestionApplication({
      runId: "advisor-run",
      lookbackDays: 3,
      respectPolling: true,
      requestRateLimitMs: 0,
      sourceConcurrency: 2,
      connectors: {
        scrape: async () => ({
          records: [],
          warnings: ["source_blocked:https://example.com/news:status:403"],
          errors: ["Could not fetch list page: https://example.com/news"],
        }),
      },
      persistence: state.persistence,
      logger: state.logger,
      normalizeUrl: (value) => value,
      now: new Date("2026-08-08T12:00:00.000Z"),
      scrapeAdvisor,
      scrapeAdvisorMinFailures: 2,
      scrapeAdvisorMaxPerRun: 1,
    });

    expect(advise).toHaveBeenCalledTimes(1);
    expect(advise).toHaveBeenCalledWith(expect.objectContaining({
      sourceId: "source-1",
      recordsCount: 0,
      consecutiveFailures: 2,
    }));
    expect(result.sources[0]).toMatchObject({
      outcome: "failed",
      scrapeAdvisory: {
        status: "completed",
        action: "review_access",
        model: "qwen3.8:latest",
      },
    });
    expect(state.updatedConfigs).toEqual([{
      listUrls: ["https://example.com/news"],
      articleLinkSelectors: ["article a[href]"],
    }]);
    expect(state.logs.some((entry) => entry.message === "Scrape advisor completed: Example News")).toBe(true);
  });

  it("fails open when advisory inference fails", async () => {
    const state = harness();
    const scrapeAdvisor: IngestionScrapeAdvisorPort = {
      advise: vi.fn(async () => {
        throw new Error("provider unavailable");
      }),
    };

    const result = await runIngestionApplication({
      runId: "advisor-fail-open",
      lookbackDays: 3,
      respectPolling: true,
      requestRateLimitMs: 0,
      connectors: {
        scrape: async () => ({ records: [], warnings: [], errors: ["Could not fetch list page"] }),
      },
      persistence: state.persistence,
      logger: state.logger,
      normalizeUrl: (value) => value,
      now: new Date("2026-08-08T12:00:00.000Z"),
      scrapeAdvisor,
      scrapeAdvisorMinFailures: 2,
      scrapeAdvisorMaxPerRun: 1,
    });

    expect(result.errorsCount).toBe(1);
    expect(result.sources[0]).toMatchObject({
      outcome: "failed",
      scrapeAdvisory: { status: "failed", advisory: true },
    });
  });

  it("enforces the per-run advisory budget across concurrent sources", async () => {
    const state = harness();
    state.persistence.listEnabledSources = async () => ["one", "two", "three"].map((name) => ({
      id: name,
      name,
      sourceType: "scrape",
      pollingMinutes: 60,
      lastFetchedAt: null,
      consecutiveFailures: 2,
      config: { listUrls: [`https://example.com/${name}`] },
    }));
    const advise = vi.fn(async (input) => ({
      status: "completed" as const,
      advisory: true as const,
      action: "manual_review" as const,
      diagnosis: `Review ${input.sourceName}`,
      confidence: 0.5,
      issueCodes: ["EMPTY_RESULT" as const],
      provider: "ollama",
      model: "qwen3.8:latest",
      durationMs: 5,
    }));

    const result = await runIngestionApplication({
      runId: "advisor-budget",
      lookbackDays: 3,
      respectPolling: true,
      requestRateLimitMs: 0,
      sourceConcurrency: 3,
      connectors: {
        scrape: async () => ({ records: [], warnings: [], errors: ["Could not fetch list page"] }),
      },
      persistence: state.persistence,
      logger: state.logger,
      normalizeUrl: (value) => value,
      now: new Date("2026-08-08T12:00:00.000Z"),
      scrapeAdvisor: { advise },
      scrapeAdvisorMinFailures: 1,
      scrapeAdvisorMaxPerRun: 2,
    });

    expect(advise).toHaveBeenCalledTimes(2);
    expect(result.sources.filter((source) => source.scrapeAdvisory)).toHaveLength(2);
    expect(result.errorsCount).toBe(3);
  });
});
