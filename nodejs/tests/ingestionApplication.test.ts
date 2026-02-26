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
  };

  const persistence: IngestionPersistencePort = {
    async listEnabledSources() {
      return args.sources;
    },
    async appendRawItem(item) {
      harness.rawItems.push(item);
    },
    async updateSourceConfig(sourceId, nextConfig) {
      harness.updatedConfigs.push({
        sourceId,
        nextConfig: nextConfig as Record<string, unknown>,
      });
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
  });
});
