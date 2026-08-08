import { describe, expect, it } from "vitest";
import { runIngestionApplication } from "../src/services/ingestion/application.js";
import type { IngestionConnectorRegistry, IngestionLoggerPort, IngestionPersistencePort } from "../src/services/ingestion/ports.js";
import type { IngestionRawItemInput, IngestionSource } from "../src/services/ingestion/types.js";

interface Harness {
  logs: Array<{
    runId: string;
    level: "info" | "warning" | "error";
    step: "ingestion";
    message: string;
    sourceId?: number;
  }>;
  rawItems: IngestionRawItemInput[];
  updatedConfigs: Array<{ sourceId: number; nextConfig: Record<string, unknown> }>;
  attempts: Array<{ sourceId: unknown; attempt: Record<string, unknown> }>;
}

function buildHarness(args: { sources: IngestionSource[] }): {
  harness: Harness;
  persistence: IngestionPersistencePort;
  logger: IngestionLoggerPort;
} {
  const harness: Harness = {
    logs: [],
    rawItems: [],
    updatedConfigs: [],
    attempts: [],
  };

  const persistence: IngestionPersistencePort = {
    async listEnabledSources() {
      return args.sources;
    },
    async appendRawItem(item) {
      harness.rawItems.push(item);
      return { id: `raw-${harness.rawItems.length}`, created: true };
    },
    async updateSourceConfig(sourceId, nextConfig) {
      harness.updatedConfigs.push({
        sourceId,
        nextConfig: nextConfig as Record<string, unknown>,
      });
    },
    async recordSourceAttempt(sourceId, attempt) {
      harness.attempts.push({ sourceId, attempt: attempt as unknown as Record<string, unknown> });
    },
  };

  const logger: IngestionLoggerPort = {
    async logStep(entry) {
      harness.logs.push({
        runId: entry.runId,
        level: entry.level,
        step: entry.step,
        message: entry.message,
        sourceId: entry.sourceId,
      });
    },
  };

  return { harness, persistence, logger };
}

describe("runIngestionApplication", () => {
  it("skips source when polling window is not due", async () => {
    let connectorCallCount = 0;
    const connectors: IngestionConnectorRegistry = {
      rss: async () => {
        connectorCallCount += 1;
        return { records: [], warnings: [], errors: [] };
      },
    };

    const { harness, persistence, logger } = buildHarness({
      sources: [
        {
          id: 1,
          name: "Not Due Source",
          sourceType: "rss",
          pollingMinutes: 60,
          lastFetchedAt: new Date("2026-02-26T11:30:00.000Z"),
          config: { url: "https://example.com/rss.xml" },
        },
      ],
    });

    const result = await runIngestionApplication({
      runId: "run_not_due",
      lookbackDays: 3,
      respectPolling: true,
      requestRateLimitMs: 0,
      connectors,
      persistence,
      logger,
      now: new Date("2026-02-26T12:00:00.000Z"),
      delay: async () => {},
      normalizeUrl: (value) => value,
    });

    expect(connectorCallCount).toBe(0);
    expect(result.itemsIngested).toBe(0);
    expect(result.errorsCount).toBe(0);
    expect(result.sourceIdsForDue).toEqual([]);
    expect(result.sources).toHaveLength(1);
    expect((result.sources[0] as any).skipped).toBe(true);
    expect((result.sources[0] as any).skipReason).toBe("not_due");
    expect(harness.rawItems).toHaveLength(0);
  });

  it("ingests due source via connector ports and handles unconfigured connector skip", async () => {
    const connectors: IngestionConnectorRegistry = {
      rss: async () => ({
        records: [
          {
            externalId: "ok-1",
            title: "Fresh EV update",
            url: "https://example.com/fresh",
            publishedAt: new Date("2026-02-25T09:00:00.000Z"),
            payload: { tag: "ok" },
          },
          {
            externalId: "old-1",
            title: "Old EV update",
            url: "https://example.com/old",
            publishedAt: new Date("2025-12-01T09:00:00.000Z"),
          },
          {
            externalId: "missing-date",
            title: "Missing date article",
            url: "https://example.com/missing-date",
          },
        ],
        warnings: ["early_stop:list_page:threshold_reached"],
        errors: [],
        sourceConfigUpdates: { cursor: "next-page-token" },
      }),
      x: async () => ({
        records: [],
        warnings: ["X connector disabled: TWITTER_BEARER_TOKEN not configured"],
        errors: [],
      }),
    };

    const { harness, persistence, logger } = buildHarness({
      sources: [
        {
          id: 10,
          name: "RSS Source",
          sourceType: "rss",
          pollingMinutes: 60,
          lastFetchedAt: new Date("2026-02-26T11:30:00.000Z"),
          config: { url: "https://example.com/rss.xml" },
        },
        {
          id: 11,
          name: "X Source",
          sourceType: "x",
          pollingMinutes: 60,
          lastFetchedAt: null,
          config: { handle: "evnews" },
        },
      ],
    });

    const result = await runIngestionApplication({
      runId: "run_ports",
      lookbackDays: 3,
      respectPolling: false,
      requestRateLimitMs: 0,
      connectors,
      persistence,
      logger,
      now: new Date("2026-02-26T12:00:00.000Z"),
      delay: async () => {},
      normalizeUrl: (value) => `normalized:${value}`,
    });

    expect(result.itemsIngested).toBe(1);
    expect(result.errorsCount).toBe(0);
    expect(result.sourceIdsForDue).toEqual([10]);
    expect(result.sources).toHaveLength(2);
    expect((result.sources[0] as any).fetched).toBe(3);
    expect((result.sources[0] as any).ingested).toBe(1);
    expect((result.sources[0] as any).skippedOutOfRange).toBe(1);
    expect((result.sources[0] as any).skippedMissingPublishedAt).toBe(1);
    expect((result.sources[1] as any).skipped).toBe(true);
    expect((result.sources[1] as any).skipReason).toBe("unconfigured");

    expect(harness.rawItems).toHaveLength(1);
    expect(harness.rawItems[0].normalizedUrl).toBe("normalized:https://example.com/fresh");
    expect((harness.rawItems[0].rawPayload.signal as any).accepted).toBe(true);

    expect(harness.updatedConfigs).toEqual([
      {
        sourceId: 10,
        nextConfig: {
          url: "https://example.com/rss.xml",
          cursor: "next-page-token",
        },
      },
    ]);
    expect(harness.attempts[0]).toMatchObject({
      sourceId: 10,
      attempt: { outcome: "success", consecutiveFailures: 0 },
    });

    const dueOverrideLog = harness.logs.find((item) => item.message.includes("Source due override (manual/api run): RSS Source"));
    expect(dueOverrideLog).toBeTruthy();
  });

  it("returns connector error for unknown source type", async () => {
    const connectors: IngestionConnectorRegistry = {};
    const { harness, persistence, logger } = buildHarness({
      sources: [
        {
          id: 20,
          name: "Unknown Type Source",
          sourceType: "custom_api",
          pollingMinutes: 0,
          lastFetchedAt: null,
          config: {},
        },
      ],
    });

    const result = await runIngestionApplication({
      runId: "run_unknown",
      lookbackDays: 3,
      respectPolling: true,
      requestRateLimitMs: 0,
      connectors,
      persistence,
      logger,
      now: new Date("2026-02-26T12:00:00.000Z"),
      delay: async () => {},
      normalizeUrl: (value) => value,
    });

    expect(result.itemsIngested).toBe(0);
    expect(result.errorsCount).toBe(1);
    expect(result.sourceIdsForDue).toEqual([]);
    expect((result.sources[0] as any).errors).toEqual(["Unknown source type: custom_api"]);
    expect(harness.updatedConfigs).toHaveLength(1);
    expect(harness.attempts[0]).toMatchObject({
      sourceId: 20,
      attempt: {
        outcome: "failed",
        consecutiveFailures: 1,
        nextAttemptAt: new Date("2026-02-26T12:15:00.000Z"),
      },
    });
    expect(harness.logs.some((item) => item.message === "Source completed with errors: Unknown Type Source")).toBe(true);
  });

  it("does not call a connector while a failed source is in backoff", async () => {
    let calls = 0;
    const connectors: IngestionConnectorRegistry = {
      scrape: async () => {
        calls += 1;
        return { records: [], warnings: [], errors: [] };
      },
    };
    const { harness, persistence, logger } = buildHarness({
      sources: [{
        id: "backoff",
        name: "Backoff Source",
        sourceType: "scrape",
        pollingMinutes: 360,
        lastFetchedAt: null,
        nextAttemptAt: new Date("2026-02-26T12:15:00.000Z"),
        consecutiveFailures: 1,
        config: { listUrls: ["https://example.com/news"] },
      }],
    });

    const result = await runIngestionApplication({
      runId: "run_backoff", lookbackDays: 3, respectPolling: true, requestRateLimitMs: 0,
      connectors, persistence, logger, now: new Date("2026-02-26T12:00:00.000Z"), normalizeUrl: (value) => value,
    });

    expect(calls).toBe(0);
    expect(result.sources[0]).toMatchObject({ skipped: true, skipReason: "backoff" });
    expect(harness.attempts).toHaveLength(0);
    expect(harness.logs.some((item) => item.message.startsWith("Source skipped (backoff): Backoff Source"))).toBe(true);
  });

  it("does not count a previously persisted feed item as newly ingested", async () => {
    const connectors: IngestionConnectorRegistry = {
      rss: async () => ({ records: [{ externalId: "seen", title: "Seen", url: "https://example.com/seen", publishedAt: new Date("2026-02-26T10:00:00Z") }], warnings: [], errors: [] }),
    };
    const { persistence, logger } = buildHarness({ sources: [{ id: "1", name: "rss", sourceType: "rss", pollingMinutes: 60, lastFetchedAt: null, config: { url: "https://example.com/rss" } }] });
    persistence.appendRawItem = async () => ({ id: "existing", created: false });
    const result = await runIngestionApplication({
      runId: "repeat", lookbackDays: 3, respectPolling: true, requestRateLimitMs: 0,
      connectors, persistence, logger, now: new Date("2026-02-26T12:00:00Z"), normalizeUrl: (value) => value,
    });
    expect(result.itemsIngested).toBe(0);
    expect(result.sources[0]).toMatchObject({ fetched: 1, ingested: 0 });
  });

  it("runs due sources through a bounded worker pool while preserving summary order", async () => {
    let active = 0;
    let maxActive = 0;
    const completed: string[] = [];
    const connectors: IngestionConnectorRegistry = {
      rss: async (_config, sourceName) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, sourceName === "one" ? 30 : 5));
        completed.push(sourceName);
        active -= 1;
        return { records: [], warnings: [], errors: [] };
      },
    };
    const sources = ["one", "two", "three"].map((name, index) => ({
      id: String(index + 1),
      name,
      sourceType: "rss",
      pollingMinutes: 60,
      lastFetchedAt: null,
      config: { url: `https://example.com/${name}.xml` },
    }));
    const { persistence, logger } = buildHarness({ sources });

    const result = await runIngestionApplication({
      runId: "run_concurrent",
      lookbackDays: 3,
      respectPolling: true,
      requestRateLimitMs: 0,
      sourceConcurrency: 2,
      connectors,
      persistence,
      logger,
      now: new Date("2026-02-26T12:00:00.000Z"),
      delay: async () => {},
      normalizeUrl: (value) => value,
    });

    expect(maxActive).toBe(2);
    expect(completed[0]).toBe("two");
    expect(result.sources.map((source) => source.sourceName)).toEqual(["one", "two", "three"]);
  });
});
