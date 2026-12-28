import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  RSS_RATE_LIMIT_STATUS_THROTTLED,
  RssRateLimitBackoffHandler,
  createInMemoryRssRateLimitPorts,
  type RssRateLimitFetchResult,
} from "../../../src/services/connectors/rssRateLimitBackoff.js";

type BackoffCtx = {
  ports: ReturnType<typeof createInMemoryRssRateLimitPorts>;
  handler: RssRateLimitBackoffHandler;
  feedUrl: string;
  retryAfterHeader: string;
  nowMs: number;
  fetchCalls: number;
  firstResult: RssRateLimitFetchResult | null;
};

let ctx: BackoffCtx;

Given("an external RSS source at {string}", (feedUrl: string) => {
  const ports = createInMemoryRssRateLimitPorts();
  const baseMs = Date.parse("2026-12-28T06:00:00.000Z");
  ctx = {
    ports,
    handler: new RssRateLimitBackoffHandler(ports.store, ports.outbox, {
      now: () => new Date(ctx.nowMs),
    }),
    feedUrl,
    retryAfterHeader: "60",
    nowMs: baseMs,
    fetchCalls: 0,
    firstResult: null,
  };
});

Given("the external RSS host responds with HTTP {int} and Retry-After {string}", (_status: number, retryAfter: string) => {
  ctx.retryAfterHeader = retryAfter;
});

When("the DEN-132 RSS ingestion rate-limit backoff handler executes", async () => {
  ctx.firstResult = await ctx.handler.fetchWithBackoff({
    sourceId: "src-ev-rl-1",
    feedUrl: ctx.feedUrl,
    fetchFeed: async () => {
      ctx.fetchCalls += 1;
      return {
        statusCode: 429,
        retryAfter: ctx.retryAfterHeader,
        items: [],
      };
    },
  });
});

Then(
  "the backoff state is stored in the rate-limit collection with status {string} and an expiration timestamp",
  async (expectedStatus: string) => {
    const state = await ctx.ports.store.getHostBackoff("feeds.ev.example");
    assert.ok(state, "Expected stored backoff state for host");
    assert.equal(state.status, expectedStatus);
    assert.equal(state.status, RSS_RATE_LIMIT_STATUS_THROTTLED);
    assert.equal(state.expiresAt, "2026-12-28T06:02:00.000Z");
  },
);

Then("rate-limit outbox event {string} is emitted", (eventType: string) => {
  const events = ctx.ports.outboxEvents();
  assert.ok(
    events.some((e) => e.type === eventType),
    `Expected outbox event ${eventType}, got ${JSON.stringify(events.map((e) => e.type))}`,
  );
});

Then("subsequent requests to host {string} are paused until the backoff window expires", async (_host: string) => {
  const pausedRes = await ctx.handler.fetchWithBackoff({
    sourceId: "src-ev-rl-1",
    feedUrl: ctx.feedUrl,
    fetchFeed: async () => {
      ctx.fetchCalls += 1;
      return { statusCode: 200, items: [{ title: "Should not run", link: "https://feeds.ev.example/1" }] };
    },
  });
  assert.equal(pausedRes.paused, true);
  assert.equal(ctx.fetchCalls, 1, "Expected host request to be paused without calling fetchFeed");

  // Advance clock past 120s window
  ctx.nowMs += 121_000;
  const resumedRes = await ctx.handler.fetchWithBackoff({
    sourceId: "src-ev-rl-1",
    feedUrl: ctx.feedUrl,
    fetchFeed: async () => {
      ctx.fetchCalls += 1;
      return { statusCode: 200, items: [{ title: "Resumed Story", link: "https://feeds.ev.example/2" }] };
    },
  });
  assert.equal(resumedRes.paused, false);
  assert.equal(resumedRes.items.length, 1);
  assert.equal(ctx.fetchCalls, 2);
});
