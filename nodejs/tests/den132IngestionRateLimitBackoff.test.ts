import { describe, expect, it } from "vitest";
import {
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
    expect(calculateBackoffWindowSeconds("Mon, 28 Dec 2026 06:03:00 GMT", now)).toBe(180);
    expect(calculateBackoffWindowSeconds(undefined, now, { RSS_RATE_LIMIT_DEFAULT_BACKOFF_SEC: "45" })).toBe(45);
    expect(calculateBackoffWindowSeconds("99999", now, { RSS_RATE_LIMIT_MAX_BACKOFF_SEC: "600" })).toBe(600);
    expect(calculateBackoffWindowSeconds("invalid", now)).toBe(60);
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
});
