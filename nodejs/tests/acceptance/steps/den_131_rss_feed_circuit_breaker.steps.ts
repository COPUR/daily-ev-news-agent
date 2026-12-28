import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  RSS_CIRCUIT_BREAKER_TRIPPED_REASON,
  RssFeedCircuitBreaker,
  createInMemoryRssCircuitBreakerPorts,
  type RssCircuitIngestionResult,
} from "../../../src/services/connectors/rssCircuitBreaker.js";

type BreakerCtx = {
  ports: ReturnType<typeof createInMemoryRssCircuitBreakerPorts>;
  breaker: RssFeedCircuitBreaker;
  primaryUrl: string;
  backupUrl: string;
  statusSequence: number[];
  lastResult: RssCircuitIngestionResult | null;
};

let ctx: BreakerCtx;

Given(
  "a news ingestion source with primary RSS feed {string} and backup feed {string}",
  (primaryUrl: string, backupUrl: string) => {
    const ports = createInMemoryRssCircuitBreakerPorts();
    const breaker = new RssFeedCircuitBreaker(ports.isolation, ports.outbox, {
      failureThreshold: 3,
    });
    ctx = {
      ports,
      breaker,
      primaryUrl,
      backupUrl,
      statusSequence: [],
      lastResult: null,
    };
  },
);

Given("the primary RSS feed returns HTTP {int} for {int} consecutive attempts", (statusCode: number, count: number) => {
  ctx.statusSequence = Array.from({ length: count }, () => statusCode);
});

When("the DEN-131 RSS ingestion circuit breaker executes", async () => {
  let primaryCalls = 0;
  const fetchFeed = async (url: string) => {
    if (url === ctx.primaryUrl) {
      const status = ctx.statusSequence[primaryCalls] ?? 503;
      primaryCalls += 1;
      return { statusCode: status, items: [] };
    }
    return {
      statusCode: 200,
      items: [{ title: "Backup EV Story", link: `${url}/story-1` }],
    };
  };

  for (let i = 0; i < ctx.statusSequence.length; i += 1) {
    ctx.lastResult = await ctx.breaker.ingestWithFailover({
      sourceId: "src-ev-1",
      primaryUrl: ctx.primaryUrl,
      backupUrls: [ctx.backupUrl],
      fetchFeed,
    });
  }
});

Then("the primary feed endpoint is stored in the isolation collection with reason {string}", async (reason: string) => {
  const isolated = await ctx.ports.isolation.listTrippedEndpoints();
  assert.equal(isolated.length, 1);
  assert.equal(isolated[0].endpointUrl, ctx.primaryUrl);
  assert.equal(isolated[0].reason, reason);
  assert.equal(isolated[0].reason, RSS_CIRCUIT_BREAKER_TRIPPED_REASON);
});

Then("outbox event {string} is emitted", (eventType: string) => {
  const events = ctx.ports.outboxEvents();
  assert.ok(
    events.some((ev) => ev.type === eventType),
    `Expected outbox event ${eventType}, got ${JSON.stringify(events.map((e) => e.type))}`,
  );
});

Then("ingestion automatically routes to the secondary backup feed {string}", (backupUrl: string) => {
  assert.ok(ctx.lastResult);
  assert.equal(ctx.lastResult.routedToBackup, true);
  assert.equal(ctx.lastResult.usedFeedUrl, backupUrl);
  assert.equal(ctx.lastResult.items.length, 1);
});
