import { describe, expect, it } from "vitest";
import {
  RSS_CIRCUIT_BREAKER_TRIPPED_REASON,
  RssFeedCircuitBreaker,
  createInMemoryRssCircuitBreakerPorts,
  parseRssCircuitBreakerThreshold,
} from "../src/services/connectors/rssCircuitBreaker.js";

describe("DEN-131 RSS feed HTTP 5xx circuit breaker", () => {
  it("counts HTTP 5xx errors, trips at threshold, isolates endpoint, emits event, and routes to backup feed", async () => {
    const ports = createInMemoryRssCircuitBreakerPorts();
    const breaker = new RssFeedCircuitBreaker(ports.isolation, ports.outbox, {
      failureThreshold: 3,
      now: () => new Date("2026-12-28T05:45:00.000Z"),
    });

    const primaryUrl = "https://primary.ev.example/rss.xml";
    const backupUrl = "https://backup.ev.example/rss.xml";
    let primaryHits = 0;

    const fetchFeed = async (url: string) => {
      if (url === primaryUrl) {
        primaryHits += 1;
        return { statusCode: 503, items: [] };
      }
      return {
        statusCode: 200,
        items: [{ title: "EV Solid State News", link: "https://backup.ev.example/story-1" }],
      };
    };

    const r1 = await breaker.ingestWithFailover({ sourceId: "src-1", primaryUrl, backupUrls: [backupUrl], fetchFeed });
    const r2 = await breaker.ingestWithFailover({ sourceId: "src-1", primaryUrl, backupUrls: [backupUrl], fetchFeed });
    expect(r1.circuitTripped).toBe(false);
    expect(r2.circuitTripped).toBe(false);
    expect(await ports.isolation.listTrippedEndpoints()).toHaveLength(0);

    const r3 = await breaker.ingestWithFailover({ sourceId: "src-1", primaryUrl, backupUrls: [backupUrl], fetchFeed });
    expect(r3.circuitTripped).toBe(true);
    expect(r3.routedToBackup).toBe(true);
    expect(r3.usedFeedUrl).toBe(backupUrl);
    expect(r3.items).toHaveLength(1);

    const isolated = await ports.isolation.listTrippedEndpoints();
    expect(isolated).toHaveLength(1);
    expect(isolated[0].endpointUrl).toBe(primaryUrl);
    expect(isolated[0].reason).toBe(RSS_CIRCUIT_BREAKER_TRIPPED_REASON);
    expect(isolated[0].consecutive5xxCount).toBe(3);

    const events = ports.outboxEvents();
    expect(events.map((e) => e.type)).toEqual(["news.source.circuit_breaker_tripped.v1"]);

    // Subsequent call while OPEN bypasses primary completely and routes directly to backup
    const r4 = await breaker.ingestWithFailover({ sourceId: "src-1", primaryUrl, backupUrls: [backupUrl], fetchFeed });
    expect(primaryHits).toBe(3);
    expect(r4.routedToBackup).toBe(true);
    expect(r4.usedFeedUrl).toBe(backupUrl);
  });

  it("resets HTTP 5xx counter on 2xx success and does not trip on HTTP 4xx", async () => {
    const ports = createInMemoryRssCircuitBreakerPorts();
    const breaker = new RssFeedCircuitBreaker(ports.isolation, ports.outbox, {
      failureThreshold: 2,
    });
    const primaryUrl = "https://healthy.ev.example/rss.xml";

    const statuses = [502, 200, 404, 500];
    let idx = 0;
    const fetchFeed = async () => {
      const statusCode = statuses[idx++] ?? 200;
      return { statusCode, items: statusCode === 200 ? [{ title: "OK", link: "https://healthy.ev.example/1" }] : [] };
    };

    await breaker.ingestWithFailover({ sourceId: "src-2", primaryUrl, backupUrls: [], fetchFeed });
    const okRes = await breaker.ingestWithFailover({ sourceId: "src-2", primaryUrl, backupUrls: [], fetchFeed });
    expect(okRes.usedFeedUrl).toBe(primaryUrl);
    expect(okRes.routedToBackup).toBe(false);

    await breaker.ingestWithFailover({ sourceId: "src-2", primaryUrl, backupUrls: [], fetchFeed });
    await breaker.ingestWithFailover({ sourceId: "src-2", primaryUrl, backupUrls: [], fetchFeed });
    expect(await ports.isolation.listTrippedEndpoints()).toHaveLength(0);
    expect(ports.outboxEvents()).toHaveLength(0);
  });

  it("parses Twelve-Factor threshold from env and returns 503 when all backup feeds fail", async () => {
    expect(parseRssCircuitBreakerThreshold(undefined, { RSS_CIRCUIT_BREAKER_THRESHOLD: "4" })).toBe(4);
    expect(parseRssCircuitBreakerThreshold(undefined, {})).toBe(3);

    const ports = createInMemoryRssCircuitBreakerPorts();
    const breaker = new RssFeedCircuitBreaker(ports.isolation, ports.outbox, {
      failureThreshold: 1,
    });
    const res = await breaker.ingestWithFailover({
      sourceId: "src-3",
      primaryUrl: "https://down.ev.example/rss.xml",
      backupUrls: ["https://backup-down.ev.example/rss.xml"],
      fetchFeed: async () => ({ statusCode: 503, items: [] }),
    });
    expect(res.circuitTripped).toBe(true);
    expect(res.routedToBackup).toBe(false);
    expect(res.statusCode).toBe(503);
  });
});
