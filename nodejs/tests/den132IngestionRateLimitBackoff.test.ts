import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  RSS_RATE_LIMIT_DEFAULTS,
  RSS_RATE_LIMIT_EVENT_TYPE,
  RSS_RATE_LIMIT_STATUS_THROTTLED,
  RssRateLimitBackoffHandler,
  calculateBackoffWindowSeconds,
  createInMemoryRssRateLimitPorts,
} from "../src/services/connectors/rssRateLimitBackoff.js";

describe("DEN-132 HTTP 429 adaptive rate-limit backoff", () => {
  it("calculates adaptive backoff window from numeric seconds, HTTP-date Retry-After, and Twelve-Factor defaults", () => {
    const now = new Date("2026-12-28T06:00:00.000Z");
    expect(calculateBackoffWindowSeconds("120", now)).toBe(120);
    expect(calculateBackoffWindowSeconds(45.2, now)).toBe(46);
    expect(calculateBackoffWindowSeconds("Mon, 28 Dec 2026 06:03:00 GMT", now)).toBe(180);
    expect(calculateBackoffWindowSeconds(undefined, now, { RSS_RATE_LIMIT_DEFAULT_BACKOFF_SEC: "45" })).toBe(45);
    expect(calculateBackoffWindowSeconds("99999", now, { RSS_RATE_LIMIT_MAX_BACKOFF_SEC: "600" })).toBe(600);
    expect(calculateBackoffWindowSeconds("invalid", now)).toBe(60);
    // Past HTTP-date and non-positive numeric values consistently fall back to defaultBackoffSeconds
    expect(calculateBackoffWindowSeconds("Mon, 28 Dec 2026 05:59:00 GMT", now)).toBe(60);
    expect(calculateBackoffWindowSeconds(0, now)).toBe(60);
    expect(calculateBackoffWindowSeconds(-10, now)).toBe(60);
    expect(calculateBackoffWindowSeconds("0", now)).toBe(60);
    expect(calculateBackoffWindowSeconds("0.0", now)).toBe(60);
  });

  it("stores THROTTLED state with expiration, emits news.source.rate_limit_throttled.v1, pauses host, and resumes after expiry", async () => {
    const ports = createInMemoryRssRateLimitPorts();
    let nowMs = Date.parse("2026-12-28T06:00:00.000Z");
    const handler = new RssRateLimitBackoffHandler(ports.store, ports.outbox, {
      now: () => new Date(nowMs),
    });

    const feedUrl = "https://feeds.ev.example/rss.xml";
    let calls = 0;

    const r1 = await handler.fetchWithBackoff({
      sourceId: "src-1",
      feedUrl,
      fetchFeed: async () => {
        calls += 1;
        return { statusCode: 429, retryAfter: "90", items: [] };
      },
    });

    expect(r1.throttled).toBe(true);
    expect(r1.paused).toBe(false);
    expect(r1.expiresAt).toBe("2026-12-28T06:01:30.000Z");

    const stored = await ports.store.getHostBackoff("feeds.ev.example");
    expect(stored?.status).toBe(RSS_RATE_LIMIT_STATUS_THROTTLED);
    expect(stored?.expiresAt).toBe("2026-12-28T06:01:30.000Z");

    const events = ports.outboxEvents();
    expect(events.map((e) => e.type)).toEqual([RSS_RATE_LIMIT_EVENT_TYPE]);

    // While inside backoff window, request is paused
    const r2 = await handler.fetchWithBackoff({
      sourceId: "src-1",
      feedUrl,
      fetchFeed: async () => {
        calls += 1;
        return { statusCode: 200, items: [] };
      },
    });
    expect(r2.paused).toBe(true);
    expect(r2.throttled).toBe(true);
    expect(calls).toBe(1);

    // After backoff expires, host resumes and clears throttled state
    nowMs += 91_000;
    const r3 = await handler.fetchWithBackoff({
      sourceId: "src-1",
      feedUrl,
      fetchFeed: async () => {
        calls += 1;
        return { statusCode: 200, items: [{ title: "EV Update", link: "https://feeds.ev.example/1" }] };
      },
    });
    expect(r3.paused).toBe(false);
    expect(r3.throttled).toBe(false);
    expect(r3.items).toHaveLength(1);
    expect(calls).toBe(2);
    expect(await ports.store.getHostBackoff("feeds.ev.example")).toBeNull();
  });

  it("rejects empty sourceId and non-HTTP(S) feed URLs", async () => {
    const ports = createInMemoryRssRateLimitPorts();
    const handler = new RssRateLimitBackoffHandler(ports.store, ports.outbox);

    await expect(
      handler.fetchWithBackoff({
        sourceId: "   ",
        feedUrl: "https://feeds.ev.example/rss.xml",
        fetchFeed: async () => ({ statusCode: 200, items: [] }),
      }),
    ).rejects.toThrow(/sourceId/i);

    await expect(
      handler.fetchWithBackoff({
        sourceId: "src-1",
        feedUrl: "file:///etc/passwd",
        fetchFeed: async () => ({ statusCode: 200, items: [] }),
      }),
    ).rejects.toThrow(/http/i);

    await expect(
      handler.fetchWithBackoff({
        sourceId: "src-1",
        feedUrl: "ftp://feeds.ev.example/rss.xml",
        fetchFeed: async () => ({ statusCode: 200, items: [] }),
      }),
    ).rejects.toThrow(/http/i);
  });

  it("normalizes host lookups case-insensitively, isolates unrelated hosts, computes expiry from response time, and caps outbox ring buffer", async () => {
    const ports = createInMemoryRssRateLimitPorts();
    let nowMs = Date.parse("2026-12-28T06:00:00.000Z");
    const handler = new RssRateLimitBackoffHandler(ports.store, ports.outbox, {
      now: () => new Date(nowMs),
    });

    const r429 = await handler.fetchWithBackoff({
      sourceId: " src-case ",
      feedUrl: "https://Feeds.EV.Example/rss.xml",
      fetchFeed: async () => {
        nowMs += 5_000; // Simulate 5s upstream delay before 429 response arrives
        return { statusCode: 429, retryAfter: "30", items: [] };
      },
    });
    expect(r429.sourceId).toBe("src-case");
    expect(r429.host).toBe("feeds.ev.example");
    expect(r429.expiresAt).toBe("2026-12-28T06:00:35.000Z");

    // Case-insensitive store lookup and clear
    const lookup = await ports.store.getHostBackoff("FEEDS.EV.EXAMPLE");
    expect(lookup?.host).toBe("feeds.ev.example");

    // Unrelated host is not paused
    const unrelatedItems = [{ title: "Other EV Story", link: "https://other.ev.example/1" }];
    const otherRes = await handler.fetchWithBackoff({
      sourceId: "src-other",
      feedUrl: "https://other.ev.example/rss.xml",
      fetchFeed: async () => ({ statusCode: 200, items: unrelatedItems }),
    });
    expect(otherRes.paused).toBe(false);
    expect(otherRes.items).toHaveLength(1);
    // Returned items array is defensively cloned
    unrelatedItems.push({ title: "Mutated", link: "https://other.ev.example/2" });
    expect(otherRes.items).toHaveLength(1);

    // Outbox ring buffer caps at RSS_RATE_LIMIT_DEFAULTS.maxOutboxEvents
    for (let i = 0; i < RSS_RATE_LIMIT_DEFAULTS.maxOutboxEvents + 5; i += 1) {
      await ports.outbox.append({
        specversion: "1.0",
        id: `evt-${i}`,
        source: "/den/services/connectors/rss-rate-limit-backoff",
        type: RSS_RATE_LIMIT_EVENT_TYPE,
        subject: `src-${i}:host-${i}.example`,
        time: new Date(nowMs).toISOString(),
        datacontenttype: "application/json",
        data: { index: i },
      });
    }
    expect(ports.outboxEvents()).toHaveLength(RSS_RATE_LIMIT_DEFAULTS.maxOutboxEvents);
  });

  it("documents RSS_RATE_LIMIT_DEFAULT_BACKOFF_SEC and RSS_RATE_LIMIT_MAX_BACKOFF_SEC in nodejs/.env.example (12-Factor Factor III)", () => {
    const envExamplePath = path.resolve(process.cwd(), ".env.example");
    const envExample = fs.readFileSync(envExamplePath, "utf8");
    expect(envExample).toMatch(/^RSS_RATE_LIMIT_DEFAULT_BACKOFF_SEC=60$/m);
    expect(envExample).toMatch(/^RSS_RATE_LIMIT_MAX_BACKOFF_SEC=3600$/m);
  });
});
