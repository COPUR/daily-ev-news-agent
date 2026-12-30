import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  RSS_RATE_LIMIT_STATUS_THROTTLED,
  RssRateLimitBackoffHandler,
  calculateBackoffWindowSeconds,
  createInMemoryRssRateLimitPorts,
  type RssRateLimitFetchResult,
} from "../../../src/services/connectors/rssRateLimitBackoff.js";

type BackoffCtx = {
  ports: ReturnType<typeof createInMemoryRssRateLimitPorts>;
  handler: RssRateLimitBackoffHandler;
  feedUrl: string;
  host: string;
  statusCode: number;
  retryAfterHeader: string;
  nowMs: number;
  expectedBackoffSec: number;
  expectedExpiresAt: string;
  fetchCalls: number;
  firstResult: RssRateLimitFetchResult | null;
};

const contexts = new WeakMap<object, BackoffCtx>();

function getContext(world: object): BackoffCtx {
  const ctx = contexts.get(world);
  if (!ctx) {
    throw new Error("DEN-132 scenario context was not initialized");
  }
  return ctx;
}

Given("an external RSS source at {string}", function (this: object, feedUrl: string) {
  const ports = createInMemoryRssRateLimitPorts();
  const baseMs = Date.parse("2026-12-28T06:00:00.000Z");
  const ctx: BackoffCtx = {
    ports,
    handler: new RssRateLimitBackoffHandler(ports.store, ports.outbox, {
      now: () => new Date(ctx.nowMs),
    }),
    feedUrl,
    host: new URL(feedUrl).hostname.toLowerCase(),
    statusCode: 429,
    retryAfterHeader: "60",
    nowMs: baseMs,
    expectedBackoffSec: 60,
    expectedExpiresAt: new Date(baseMs + 60_000).toISOString(),
    fetchCalls: 0,
    firstResult: null,
  };
  contexts.set(this, ctx);
});

Given(
  "the external RSS host responds with HTTP {int} and Retry-After {string}",
  function (this: object, status: number, retryAfter: string) {
    const ctx = getContext(this);
    ctx.statusCode = status;
    ctx.retryAfterHeader = retryAfter;
    const sec = calculateBackoffWindowSeconds(retryAfter, new Date(ctx.nowMs));
    ctx.expectedBackoffSec = sec;
    ctx.expectedExpiresAt = new Date(ctx.nowMs + sec * 1000).toISOString();
  },
);

When("the DEN-132 RSS ingestion rate-limit backoff handler executes", async function (this: object) {
  const ctx = getContext(this);
  ctx.firstResult = await ctx.handler.fetchWithBackoff({
    sourceId: "src-ev-rl-1",
    feedUrl: ctx.feedUrl,
    fetchFeed: async () => {
      ctx.fetchCalls += 1;
      return {
        statusCode: ctx.statusCode,
        retryAfter: ctx.retryAfterHeader,
        items: [],
      };
    },
  });
});

Then(
  "the backoff state is stored in the rate-limit collection with status {string} and an expiration timestamp",
  async function (this: object, expectedStatus: string) {
    const ctx = getContext(this);
    const state = await ctx.ports.store.getHostBackoff(ctx.host.toUpperCase());
    assert.ok(state, `Expected stored backoff state for host ${ctx.host}`);
    assert.equal(state.status, expectedStatus);
    assert.equal(state.status, RSS_RATE_LIMIT_STATUS_THROTTLED);
    assert.equal(state.backoffSeconds, ctx.expectedBackoffSec);
    assert.equal(state.expiresAt, ctx.expectedExpiresAt);
  },
);

Then("rate-limit outbox event {string} is emitted", function (this: object, eventType: string) {
  const ctx = getContext(this);
  const events = ctx.ports.outboxEvents();
  assert.ok(
    events.some((e) => e.type === eventType),
    `Expected outbox event ${eventType}, got ${JSON.stringify(events.map((e) => e.type))}`,
  );
});

Then(
  "subsequent requests to host {string} are paused until the backoff window expires",
  async function (this: object, host: string) {
    const ctx = getContext(this);
    assert.equal(host.toLowerCase(), ctx.host);
    const pausedRes = await ctx.handler.fetchWithBackoff({
      sourceId: "src-ev-rl-1",
      feedUrl: `https://${host}/secondary.xml`,
      fetchFeed: async () => {
        ctx.fetchCalls += 1;
        return { statusCode: 200, items: [{ title: "Should not run", link: `https://${host}/1` }] };
      },
    });
    assert.equal(pausedRes.paused, true);
    assert.equal(ctx.fetchCalls, 1, "Expected host request to be paused without calling fetchFeed");

    ctx.nowMs += (ctx.expectedBackoffSec + 1) * 1000;
    const resumedRes = await ctx.handler.fetchWithBackoff({
      sourceId: "src-ev-rl-1",
      feedUrl: `https://${host}/secondary.xml`,
      fetchFeed: async () => {
        ctx.fetchCalls += 1;
        return { statusCode: 200, items: [{ title: "Resumed Story", link: `https://${host}/2` }] };
      },
    });
    assert.equal(resumedRes.paused, false);
    assert.equal(resumedRes.items.length, 1);
    assert.equal(ctx.fetchCalls, 2);
  },
);

Then(
  "requests to an unrelated host {string} proceed without being paused",
  async function (this: object, unrelatedUrl: string) {
    const ctx = getContext(this);
    let unrelatedCalls = 0;
    const res = await ctx.handler.fetchWithBackoff({
      sourceId: "src-ev-rl-2",
      feedUrl: unrelatedUrl,
      fetchFeed: async () => {
        unrelatedCalls += 1;
        return {
          statusCode: 200,
          items: [{ title: "Unrelated EV Story", link: `${unrelatedUrl}#1` }],
        };
      },
    });
    assert.equal(res.paused, false);
    assert.equal(res.throttled, false);
    assert.equal(res.items.length, 1);
    assert.equal(unrelatedCalls, 1);
  },
);
