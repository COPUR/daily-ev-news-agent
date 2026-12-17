import { describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import {
  INGESTION_FALLBACK_IO_BUDGETS,
  runIngestionApplication,
} from "../src/services/ingestion/application.js";
import type {
  IngestionConnectorRegistry,
  IngestionLoggerPort,
  IngestionPersistencePort,
} from "../src/services/ingestion/ports.js";
import type { IngestionRawItemInput, IngestionSource } from "../src/services/ingestion/types.js";

function createTestHarness(source: IngestionSource) {
  const rawItems: IngestionRawItemInput[] = [];
  const attempts: Array<Record<string, unknown>> = [];
  const logs: Array<Record<string, unknown>> = [];
  const persistence: IngestionPersistencePort = {
    async listEnabledSources() {
      return [source];
    },
    async appendRawItem(item) {
      rawItems.push(item);
      return { id: `raw-${rawItems.length}`, created: true };
    },
    async updateSourceConfig() {},
    async recordSourceAttempt(_sourceId, attempt) {
      attempts.push(attempt as unknown as Record<string, unknown>);
    },
  };
  const logger: IngestionLoggerPort = {
    async logStep(entry) {
      logs.push(entry as unknown as Record<string, unknown>);
    },
  };
  return { rawItems, attempts, logs, persistence, logger };
}

describe("DEN-11 Feed/API-first fallback for repeatedly blocked scrape sources", () => {
  it("fails closed by default on env.INGESTION_FEED_FALLBACK_ENABLED and enforces bounded fallback I/O budget", () => {
    expect(env.INGESTION_FEED_FALLBACK_ENABLED).toBe(false);
    expect(INGESTION_FALLBACK_IO_BUDGETS.maxFallbackConnectorCalls).toBeLessThanOrEqual(2);
  });

  it("switches to official feed/API first when consecutiveFailures >= 2 and resets failure streak upon accepted records", async () => {
    let scrapeCalls = 0;
    let apiCalls = 0;
    let rssCalls = 0;
    const now = new Date("2026-12-17T09:00:00Z");

    const source: IngestionSource = {
      id: "src-blocked-with-feed",
      name: "Blocked Auto Outlet",
      sourceType: "scrape",
      pollingMinutes: 60,
      lastFetchedAt: new Date("2026-12-17T06:00:00Z"),
      consecutiveFailures: 2,
      lastAttemptError: "source_blocked:list_403:http_403",
      config: {
        listUrls: ["https://blocked-outlet.example/news"],
        apiFallbackUrl: "https://api.blocked-outlet.example/v1/ev-news.json",
        feedFallbackUrl: "https://blocked-outlet.example/rss.xml",
      },
    };

    const connectors: IngestionConnectorRegistry = {
      scrape: async () => {
        scrapeCalls += 1;
        return { records: [], warnings: ["source_blocked:list_403:http_403"], errors: ["http 403"] };
      },
      official_api: async () => {
        apiCalls += 1;
        return {
          records: [
            {
              externalId: "ev-item-1",
              title: "BYD announces 1000kW megawatt charging battery update for Turkiye fleet",
              url: "https://blocked-outlet.example/news/byd-1000kw-turkiye",
              summary: "Battery megawatt charging rollout in Turkiye electric vehicle network.",
              publishedAt: new Date("2026-12-17T08:00:00Z"),
              payload: { channel: "official_api" },
            },
          ],
          warnings: [],
          errors: [],
        };
      },
      rss: async () => {
        rssCalls += 1;
        return { records: [], warnings: [], errors: [] };
      },
    };

    const { rawItems, attempts, persistence, logger } = createTestHarness(source);
    const result = await runIngestionApplication({
      runId: "run-den11-api-first",
      lookbackDays: 3,
      respectPolling: false,
      requestRateLimitMs: 0,
      feedFallbackEnabled: true,
      connectors,
      persistence,
      logger,
      now,
      delay: async () => {},
      normalizeUrl: (u) => u,
    });

    expect(scrapeCalls).toBe(0);
    expect(apiCalls).toBe(1);
    expect(rssCalls).toBe(0);
    expect(result.itemsIngested).toBe(1);
    expect(rawItems).toHaveLength(1);
    expect(attempts[0]?.consecutiveFailures).toBe(0);
    expect(attempts[0]?.outcome).toBe("success");
    expect(result.sources[0]).toMatchObject({
      fallbackUsed: true,
      fallbackChannel: "official_api",
      fallbackSucceeded: true,
      sourceDisabled: false,
    });
  });

  it("emits an explicit source-disabled reason after 3 consecutive blocked runs without working fallback and blocks unsafe loopback fallback URLs", async () => {
    let rssCalls = 0;
    const now = new Date("2026-12-17T09:00:00Z");

    const source: IngestionSource = {
      id: "src-blocked-no-fallback",
      name: "Locked Outlet",
      sourceType: "scrape",
      pollingMinutes: 60,
      lastFetchedAt: new Date("2026-12-17T06:00:00Z"),
      consecutiveFailures: 2,
      config: {
        listUrls: ["https://locked-outlet.example/news"],
        feedFallbackUrl: "http://127.0.0.1:8080/internal-ssrf-feed.xml",
      },
    };

    const connectors: IngestionConnectorRegistry = {
      scrape: async () => ({
        records: [],
        warnings: ["source_blocked:list_403:http_403"],
        errors: ["http 403"],
      }),
      rss: async () => {
        rssCalls += 1;
        return { records: [], warnings: [], errors: [] };
      },
    };

    const { attempts, persistence, logger } = createTestHarness(source);
    const result = await runIngestionApplication({
      runId: "run-den11-disable",
      lookbackDays: 3,
      respectPolling: false,
      requestRateLimitMs: 0,
      feedFallbackEnabled: true,
      connectors,
      persistence,
      logger,
      now,
      delay: async () => {},
      normalizeUrl: (u) => u,
    });

    expect(rssCalls).toBe(0);
    expect(result.errorsCount).toBe(0);
    expect(attempts[0]?.consecutiveFailures).toBe(3);
    expect(attempts[0]?.outcome).toBe("blocked");
    expect(String(attempts[0]?.error)).toContain("source_disabled:");
    expect(result.sources[0]).toMatchObject({
      outcome: "blocked",
      sourceDisabled: true,
    });
    expect(String(result.sources[0]?.sourceDisabledReason)).toContain("source_disabled:");
  });
});
