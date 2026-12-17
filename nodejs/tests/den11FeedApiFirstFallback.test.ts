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

  it("fails closed by default during runIngestionApplication when feedFallbackEnabled is omitted", async () => {
    let scrapeCalls = 0;
    let apiCalls = 0;
    let rssCalls = 0;
    const now = new Date("2026-12-17T09:00:00Z");

    const source: IngestionSource = {
      id: "src-fail-closed-default",
      name: "Default Flag Disabled Outlet",
      sourceType: "scrape",
      pollingMinutes: 60,
      lastFetchedAt: new Date("2026-12-17T06:00:00Z"),
      consecutiveFailures: 2,
      config: {
        listUrls: ["https://fail-closed.example/news"],
        apiFallbackUrl: "https://api.fail-closed.example/v1/news.json",
        rssFallbackUrls: ["https://fail-closed.example/rss.xml"],
      },
    };

    const connectors: IngestionConnectorRegistry = {
      scrape: async () => {
        scrapeCalls += 1;
        return { records: [], warnings: ["source_blocked:list_403:http_403"], errors: ["http 403"] };
      },
      official_api: async () => {
        apiCalls += 1;
        return { records: [], warnings: [], errors: [] };
      },
      rss: async () => {
        rssCalls += 1;
        return { records: [], warnings: [], errors: [] };
      },
    };

    const { attempts, persistence, logger } = createTestHarness(source);
    const result = await runIngestionApplication({
      runId: "run-den11-fail-closed",
      lookbackDays: 3,
      respectPolling: false,
      requestRateLimitMs: 0,
      connectors,
      persistence,
      logger,
      now,
      delay: async () => {},
      normalizeUrl: (u) => u,
    });

    expect(scrapeCalls).toBe(1);
    expect(apiCalls).toBe(0);
    expect(rssCalls).toBe(0);
    expect(attempts[0]?.disabled).toBe(true);
    expect(result.sources[0]).toMatchObject({
      fallbackUsed: false,
      sourceDisabled: true,
      sourceDisabledReason: "source_disabled:repeated_block_fallback_disabled",
    });
  });

  it("caps fallback connector calls at maxFallbackConnectorCalls=2 when repeatedly blocked fallback returns empty/blocked and never retries blocked scraper", async () => {
    let scrapeCalls = 0;
    let apiCalls = 0;
    let rssCalls = 0;
    const now = new Date("2026-12-17T09:00:00Z");

    const source: IngestionSource = {
      id: "src-bounded-io",
      name: "Bounded Fallback Outlet",
      sourceType: "scrape",
      pollingMinutes: 60,
      lastFetchedAt: new Date("2026-12-17T06:00:00Z"),
      consecutiveFailures: 2,
      config: {
        listUrls: ["https://bounded.example/news"],
        apiFallbackUrl: "https://api.bounded.example/v1/news.json",
        rssFallbackUrls: [
          "https://bounded.example/rss-primary.xml",
          "https://bounded.example/rss-secondary.xml",
        ],
      },
    };

    const connectors: IngestionConnectorRegistry = {
      scrape: async () => {
        scrapeCalls += 1;
        return { records: [], warnings: ["source_blocked:list_403:http_403"], errors: ["http 403"] };
      },
      official_api: async () => {
        apiCalls += 1;
        throw new Error("http 403 api forbidden");
      },
      rss: async () => {
        rssCalls += 1;
        return { records: [], warnings: ["source_blocked:rss_403:http_403"], errors: ["http 403"] };
      },
    };

    const { attempts, persistence, logger } = createTestHarness(source);
    const result = await runIngestionApplication({
      runId: "run-den11-bounded-io",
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
    expect(rssCalls).toBe(1);
    expect(apiCalls + rssCalls).toBeLessThanOrEqual(INGESTION_FALLBACK_IO_BUDGETS.maxFallbackConnectorCalls);
    expect(attempts[0]?.disabled).toBe(true);
    expect(result.sources[0]).toMatchObject({
      fallbackUsed: true,
      fallbackSucceeded: false,
      sourceDisabled: true,
      sourceDisabledReason: "source_disabled:repeated_block_feed_api_fallback_failed",
    });
  });

  it("falls back immediately in the same run on live 403 using catalog rssFallbackUrls without polluting scrape config.url", async () => {
    let scrapeCalls = 0;
    let rssCalls = 0;
    const savedConfigs: Array<Record<string, unknown>> = [];
    const now = new Date("2026-12-17T09:00:00Z");

    const source: IngestionSource = {
      id: "src-live-403-catalog",
      name: "Catalog Fallback Scrape Source",
      sourceType: "scrape",
      pollingMinutes: 60,
      lastFetchedAt: new Date("2026-12-17T06:00:00Z"),
      consecutiveFailures: 0,
      config: {
        listUrls: ["https://outlet.example/news"],
        rssFallbackUrls: ["https://feeds.outlet.example/rss.xml"],
      },
    };

    const baseHarness = createTestHarness(source);
    const persistence: IngestionPersistencePort = {
      ...baseHarness.persistence,
      async updateSourceConfig(_sourceId, nextConfig) {
        savedConfigs.push(nextConfig);
      },
    };

    const connectors: IngestionConnectorRegistry = {
      scrape: async () => {
        scrapeCalls += 1;
        return { records: [], warnings: ["source_blocked:list_403:http_403"], errors: ["http 403"] };
      },
      rss: async (cfg) => {
        rssCalls += 1;
        return {
          records: [
            {
              externalId: "catalog-item-1",
              title: "CATL solid-state EV battery pack announcement",
              url: String(cfg.url || "https://feeds.outlet.example/item-1"),
              summary: "Solid-state battery production roadmap.",
              publishedAt: new Date("2026-12-17T08:15:00Z"),
            },
          ],
          warnings: [],
          errors: [],
        };
      },
    };

    const result = await runIngestionApplication({
      runId: "run-den11-live-403",
      lookbackDays: 3,
      respectPolling: false,
      requestRateLimitMs: 0,
      feedFallbackEnabled: true,
      connectors,
      persistence,
      logger: baseHarness.logger,
      now,
      delay: async () => {},
      normalizeUrl: (u) => u,
    });

    expect(scrapeCalls).toBe(1);
    expect(rssCalls).toBe(1);
    expect(result.itemsIngested).toBe(1);
    expect(savedConfigs[0]?.url).toBeUndefined();
    expect(result.sources[0]).toMatchObject({
      fallbackUsed: true,
      fallbackChannel: "official_rss",
      fallbackSucceeded: true,
      sourceDisabled: false,
    });
  });

  it("emits an explicit source-disabled reason after 3 consecutive blocked runs and blocks SSRF bypass vectors and terminally disabled sources", async () => {
    let rssCalls = 0;
    let scrapeCalls = 0;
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
        apiFallbackUrls: [
          "http://[::ffff:127.0.0.1]/admin",
          "http://[::ffff:169.254.169.254]/latest/meta-data",
          "http://[fd00:ec2::254]/latest/meta-data",
          "http://[fe80::1]/metrics",
          "http://[::]/status",
          "http://100.64.0.1/cgnat",
          "http://0.1.2.3/reserved",
          "http://metadata.google.internal/computeMetadata/v1/",
          "https://feed.example/rss.xml?api_key=leak",
        ],
        rssFallbackUrls: ["http://127.0.0.1:8080/internal-ssrf-feed.xml", "http://news.local/rss.xml"],
      },
    };

    const connectors: IngestionConnectorRegistry = {
      scrape: async () => {
        scrapeCalls += 1;
        return {
          records: [],
          warnings: ["source_blocked:list_403:http_403"],
          errors: ["http 403"],
        };
      },
      official_api: async () => {
        rssCalls += 1;
        return { records: [], warnings: [], errors: [] };
      },
      rss: async () => {
        rssCalls += 1;
        return { records: [], warnings: [], errors: [] };
      },
    };

    const { attempts, logs, persistence, logger } = createTestHarness(source);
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

    expect(scrapeCalls).toBe(1);
    expect(rssCalls).toBe(0);
    expect(result.errorsCount).toBe(0);
    expect(attempts[0]?.consecutiveFailures).toBe(3);
    expect(attempts[0]?.outcome).toBe("blocked");
    expect(attempts[0]?.disabled).toBe(true);
    expect(String(attempts[0]?.error)).toBe("source_disabled:repeated_block_unsafe_fallback_rejected");
    expect(logs.some((entry) => (entry.payload as Record<string, unknown> | undefined)?.warning === "rejected_unsafe_fallback_url")).toBe(true);
    expect(result.sources[0]).toMatchObject({
      outcome: "blocked",
      sourceDisabled: true,
      sourceDisabledReason: "source_disabled:repeated_block_unsafe_fallback_rejected",
    });

    // Subsequent runs never resume a terminally source_disabled source even after backoff expires.
    const terminallyDisabledSource: IngestionSource = {
      ...source,
      nextAttemptAt: new Date("2026-12-16T00:00:00Z"),
      lastAttemptError: "source_disabled:repeated_block_unsafe_fallback_rejected",
    };
    const rerunHarness = createTestHarness(terminallyDisabledSource);
    const rerun = await runIngestionApplication({
      runId: "run-den11-terminal-skip",
      lookbackDays: 3,
      respectPolling: true,
      requestRateLimitMs: 0,
      feedFallbackEnabled: true,
      connectors,
      persistence: rerunHarness.persistence,
      logger: rerunHarness.logger,
      now,
      delay: async () => {},
      normalizeUrl: (u) => u,
    });
    expect(scrapeCalls).toBe(1);
    expect(rssCalls).toBe(0);
    expect(rerun.sources[0]).toMatchObject({
      skipped: true,
      skipReason: "source_disabled",
      sourceDisabled: true,
      sourceDisabledReason: "source_disabled:repeated_block_unsafe_fallback_rejected",
    });
  });
});
