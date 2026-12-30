import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  RSS_CIRCUIT_BREAKER_DEFAULTS,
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

  it("skips primaryUrl in backupUrls, fails over past throwing backup feeds, resets consecutive 5xx on 4xx, and validates inputs", async () => {
    const ports = createInMemoryRssCircuitBreakerPorts();
    const breaker = new RssFeedCircuitBreaker(ports.isolation, ports.outbox, {
      failureThreshold: 2,
    });
    const primaryUrl = "https://primary-flaky.ev.example/rss.xml";
    const throwingBackup = "https://backup-timeout.ev.example/rss.xml";
    const healthyBackup = "https://backup-ok.ev.example/rss.xml";

    // Non-consecutive 5xx interrupted by 404 must NOT trip at threshold=2
    const seq = [503, 404, 503];
    let idx = 0;
    for (let i = 0; i < seq.length; i += 1) {
      const r = await breaker.ingestWithFailover({
        sourceId: "src-nonconsec",
        primaryUrl,
        backupUrls: [healthyBackup],
        fetchFeed: async () => ({ statusCode: seq[idx++], items: [] }),
      });
      expect(r.circuitTripped).toBe(false);
    }

    // Next 503 makes 2 consecutive -> trips; backup list includes primaryUrl (must be skipped) and a throwing backup before healthyBackup
    const calledUrls: string[] = [];
    const tripped = await breaker.ingestWithFailover({
      sourceId: "src-nonconsec",
      primaryUrl,
      backupUrls: ["", primaryUrl, throwingBackup, healthyBackup],
      fetchFeed: async (url) => {
        calledUrls.push(url);
        if (url === primaryUrl) return { statusCode: 503, items: [] };
        if (url === throwingBackup) throw new Error("ETIMEDOUT");
        return {
          statusCode: 200,
          items: [{ title: "Recovered EV Story", link: "https://backup-ok.ev.example/1" }],
        };
      },
    });

    expect(tripped.circuitTripped).toBe(true);
    expect(tripped.routedToBackup).toBe(true);
    expect(tripped.usedFeedUrl).toBe(healthyBackup);
    // primaryUrl called once (the triggering 503), never retried as a backup
    expect(calledUrls).toEqual([primaryUrl, throwingBackup, healthyBackup]);

    // Invalid sourceId or non-HTTP(S) primaryUrl must throw
    await expect(
      breaker.ingestWithFailover({
        sourceId: "   ",
        primaryUrl,
        backupUrls: [],
        fetchFeed: async () => ({ statusCode: 200, items: [] }),
      }),
    ).rejects.toThrow(/sourceId/i);

    await expect(
      breaker.ingestWithFailover({
        sourceId: "src-bad-url",
        primaryUrl: "file:///etc/passwd",
        backupUrls: [],
        fetchFeed: async () => ({ statusCode: 200, items: [] }),
      }),
    ).rejects.toThrow(/primaryUrl/i);
  });

  it("retains isolated membership on eviction when newer record exists and documents RSS_CIRCUIT_BREAKER_THRESHOLD in .env.example", async () => {
    const ports = createInMemoryRssCircuitBreakerPorts();
    const hotEndpoint = "https://hot.ev.example/rss.xml";

    await ports.isolation.saveTrippedEndpoint({
      id: "first-hot",
      sourceId: "src-hot",
      endpointUrl: hotEndpoint,
      consecutive5xxCount: 3,
      lastStatusCode: 503,
      reason: RSS_CIRCUIT_BREAKER_TRIPPED_REASON,
      trippedAt: "2026-12-28T05:00:00.000Z",
    });

    for (let i = 0; i < RSS_CIRCUIT_BREAKER_DEFAULTS.maxIsolationRecords - 1; i += 1) {
      await ports.isolation.saveTrippedEndpoint({
        id: `filler-${i}`,
        sourceId: "src-filler",
        endpointUrl: `https://filler-${i}.ev.example/rss.xml`,
        consecutive5xxCount: 3,
        lastStatusCode: 503,
        reason: RSS_CIRCUIT_BREAKER_TRIPPED_REASON,
        trippedAt: "2026-12-28T05:01:00.000Z",
      });
    }

    // Adding a newer record for hotEndpoint evicts "first-hot", yet hotEndpoint MUST remain tripped!
    await ports.isolation.saveTrippedEndpoint({
      id: "second-hot",
      sourceId: "src-hot",
      endpointUrl: hotEndpoint,
      consecutive5xxCount: 4,
      lastStatusCode: 502,
      reason: RSS_CIRCUIT_BREAKER_TRIPPED_REASON,
      trippedAt: "2026-12-28T05:02:00.000Z",
    });

    expect(await ports.isolation.isEndpointTripped(hotEndpoint)).toBe(true);
    expect(await ports.isolation.listTrippedEndpoints()).toHaveLength(
      RSS_CIRCUIT_BREAKER_DEFAULTS.maxIsolationRecords,
    );

    const envExample = fs.readFileSync(path.resolve(process.cwd(), ".env.example"), "utf8");
    expect(envExample).toMatch(/^RSS_CIRCUIT_BREAKER_THRESHOLD=3$/m);
  });
});
