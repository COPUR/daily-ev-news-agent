import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import { runIngestionApplication } from "../../../src/services/ingestion/application.js";
import type { IngestionConnectorRegistry, IngestionLoggerPort, IngestionPersistencePort } from "../../../src/services/ingestion/ports.js";
import type { IngestionRawItemInput, IngestionRunResult, IngestionSource, IngestionSourceAttemptInput } from "../../../src/services/ingestion/types.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den11State = {
  sources: IngestionSource[];
  attemptsBySource: Map<string, IngestionSourceAttemptInput[]>;
  scrapeCallsForFeedSource: number;
  rssCallsForFeedSource: number;
  runResult: IngestionRunResult | null;
  ingested: IngestionRawItemInput[];
};

const states = new WeakMap<DenAcceptanceWorld, Den11State>();

function getState(world: DenAcceptanceWorld): Den11State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den11State = {
    sources: [],
    attemptsBySource: new Map(),
    scrapeCallsForFeedSource: 0,
    rssCallsForFeedSource: 0,
    runResult: null,
    ingested: [],
  };
  states.set(world, created);
  return created;
}

Given("an ingestion harness with a repeatedly blocked scrape source having an official RSS fallback and another with three blocked runs and no fallback", function () {
  const state = getState(this as DenAcceptanceWorld);
  state.sources = [
    {
      id: "src-bdd-feed",
      name: "BDD Feed Fallback Source",
      sourceType: "scrape",
      pollingMinutes: 60,
      lastFetchedAt: new Date("2026-12-17T06:00:00Z"),
      consecutiveFailures: 2,
      config: {
        listUrls: ["https://ev-source-a.example/news"],
        feedFallbackUrl: "https://ev-source-a.example/rss.xml",
      },
    },
    {
      id: "src-bdd-disable",
      name: "BDD Disabled Source",
      sourceType: "scrape",
      pollingMinutes: 60,
      lastFetchedAt: new Date("2026-12-17T06:00:00Z"),
      consecutiveFailures: 2,
      config: {
        listUrls: ["https://ev-source-b.example/news"],
      },
    },
  ];
});

When("daily ingestion runs with feed and API-first fallback enabled", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const persistence: IngestionPersistencePort = {
    async listEnabledSources() {
      return state.sources;
    },
    async appendRawItem(item) {
      state.ingested.push(item);
      return { id: `raw-${state.ingested.length}`, created: true };
    },
    async updateSourceConfig() {},
    async recordSourceAttempt(sourceId, attempt) {
      const list = state.attemptsBySource.get(sourceId) ?? [];
      list.push(attempt);
      state.attemptsBySource.set(sourceId, list);
    },
  };
  const logger: IngestionLoggerPort = {
    async logStep() {},
  };
  const connectors: IngestionConnectorRegistry = {
    scrape: async (_cfg, name) => {
      if (name === "BDD Feed Fallback Source") state.scrapeCallsForFeedSource += 1;
      return { records: [], warnings: ["source_blocked:list_403:http_403"], errors: ["http 403"] };
    },
    rss: async (cfg) => {
      state.rssCallsForFeedSource += 1;
      return {
        records: [
          {
            externalId: "bdd-ev-1",
            title: "Togg fast charging battery gigafactory expansion in Turkiye",
            url: String(cfg.url || "https://ev-source-a.example/article-1"),
            summary: "Battery gigafactory and EV charging corridor update.",
            publishedAt: new Date("2026-12-17T08:30:00Z"),
          },
        ],
        warnings: [],
        errors: [],
      };
    },
  };

  state.runResult = await runIngestionApplication({
    runId: "run-bdd-den11",
    lookbackDays: 3,
    respectPolling: false,
    requestRateLimitMs: 0,
    feedFallbackEnabled: true,
    connectors,
    persistence,
    logger,
    now: new Date("2026-12-17T09:00:00Z"),
    delay: async () => {},
    normalizeUrl: (u) => u,
  });
});

Then("the source with an approved feed ingests accepted records via official_rss without retrying the blocked scraper", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.runResult);
  assert.equal(state.scrapeCallsForFeedSource, 0);
  assert.equal(state.rssCallsForFeedSource, 1);
  assert.equal(state.ingested.length, 1);
  const feedSummary = state.runResult.sources[0];
  assert.equal(feedSummary.fallbackUsed, true);
  assert.equal(feedSummary.fallbackChannel, "official_rss");
  assert.equal(feedSummary.sourceDisabled, false);
});

Then("the unrecoverable source records an explicit source_disabled reason after its third consecutive block", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.runResult);
  const disabledSummary = state.runResult.sources[1];
  assert.equal(disabledSummary.sourceDisabled, true);
  assert.ok(String(disabledSummary.sourceDisabledReason || "").startsWith("source_disabled:"));
  const disableAttempts = state.attemptsBySource.get("src-bdd-disable") ?? [];
  assert.equal(disableAttempts.length, 1);
  assert.equal(disableAttempts[0]?.disabled, true);
  assert.ok(String(disableAttempts[0]?.error || "").startsWith("source_disabled:"));
  const feedAttempts = state.attemptsBySource.get("src-bdd-feed") ?? [];
  assert.equal(feedAttempts[0]?.consecutiveFailures, 0);
});
