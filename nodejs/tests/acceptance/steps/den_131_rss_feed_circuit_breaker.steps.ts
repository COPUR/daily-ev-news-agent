import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import type { DenAcceptanceWorld } from "../support/world.js";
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
  backupUrls: string[];
  statusSequence: number[];
  primaryCalls: number;
  lastResult: RssCircuitIngestionResult | null;
};

const contexts = new WeakMap<DenAcceptanceWorld, BreakerCtx>();

function getCtx(world: DenAcceptanceWorld): BreakerCtx {
  const existing = contexts.get(world);
  if (!existing) {
    throw new Error("DEN-131 circuit breaker scenario context was not initialized.");
  }
  return existing;
}

Given(
  "a news ingestion source with primary RSS feed {string} and backup feed {string}",
  function (primaryUrl: string, backupUrl: string) {
    const ports = createInMemoryRssCircuitBreakerPorts();
    const breaker = new RssFeedCircuitBreaker(ports.isolation, ports.outbox, {
      failureThreshold: 3,
    });
    contexts.set(this as DenAcceptanceWorld, {
      ports,
      breaker,
      primaryUrl,
      backupUrls: [backupUrl],
      statusSequence: [],
      primaryCalls: 0,
      lastResult: null,
    });
  },
);

Given(
  "a news ingestion source with primary RSS feed {string} and backup feeds {string} then {string}",
  function (primaryUrl: string, backup1: string, backup2: string) {
    const ports = createInMemoryRssCircuitBreakerPorts();
    const breaker = new RssFeedCircuitBreaker(ports.isolation, ports.outbox, {
      failureThreshold: 3,
    });
    contexts.set(this as DenAcceptanceWorld, {
      ports,
      breaker,
      primaryUrl,
      backupUrls: [backup1, backup2],
      statusSequence: [],
      primaryCalls: 0,
      lastResult: null,
    });
  },
);

Given("the primary RSS feed returns HTTP {int} for {int} consecutive attempts", function (statusCode: number, count: number) {
  const ctx = getCtx(this as DenAcceptanceWorld);
  ctx.statusSequence = Array.from({ length: count }, () => statusCode);
});

When("the DEN-131 RSS ingestion circuit breaker executes", async function () {
  const ctx = getCtx(this as DenAcceptanceWorld);
  const fetchFeed = async (url: string) => {
    if (url === ctx.primaryUrl) {
      const status = ctx.statusSequence[ctx.primaryCalls] ?? 503;
      ctx.primaryCalls += 1;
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
      backupUrls: ctx.backupUrls,
      fetchFeed,
    });
  }
});

When("the DEN-131 RSS ingestion circuit breaker executes with a throwing first backup feed", async function () {
  const ctx = getCtx(this as DenAcceptanceWorld);
  const [throwingBackup] = ctx.backupUrls;
  const fetchFeed = async (url: string) => {
    if (url === ctx.primaryUrl) {
      const status = ctx.statusSequence[ctx.primaryCalls] ?? 503;
      ctx.primaryCalls += 1;
      return { statusCode: status, items: [] };
    }
    if (url === throwingBackup) {
      throw new Error("backup_feed_network_timeout");
    }
    return {
      statusCode: 200,
      items: [{ title: "Healthy Backup EV Story", link: `${url}/story-2` }],
    };
  };

  // Run threshold attempts to trip + 1 additional attempt to verify open-circuit bypass
  for (let i = 0; i < ctx.statusSequence.length + 1; i += 1) {
    ctx.lastResult = await ctx.breaker.ingestWithFailover({
      sourceId: "src-ev-2",
      primaryUrl: ctx.primaryUrl,
      backupUrls: ctx.backupUrls,
      fetchFeed,
    });
  }
});

Then("the primary feed endpoint is stored in the isolation collection with reason {string}", async function (reason: string) {
  const ctx = getCtx(this as DenAcceptanceWorld);
  const isolated = await ctx.ports.isolation.listTrippedEndpoints();
  assert.equal(isolated.length, 1);
  assert.equal(isolated[0].endpointUrl, ctx.primaryUrl);
  assert.equal(isolated[0].reason, reason);
  assert.equal(isolated[0].reason, RSS_CIRCUIT_BREAKER_TRIPPED_REASON);
});

Then("outbox event {string} is emitted", function (eventType: string) {
  const ctx = getCtx(this as DenAcceptanceWorld);
  const events = ctx.ports.outboxEvents();
  assert.ok(
    events.some((ev) => ev.type === eventType),
    `Expected outbox event ${eventType}, got ${JSON.stringify(events.map((e) => e.type))}`,
  );
});

Then("ingestion automatically routes to the secondary backup feed {string}", function (backupUrl: string) {
  const ctx = getCtx(this as DenAcceptanceWorld);
  assert.ok(ctx.lastResult);
  assert.equal(ctx.lastResult.routedToBackup, true);
  assert.equal(ctx.lastResult.usedFeedUrl, backupUrl);
  assert.equal(ctx.lastResult.items.length, 1);
});

Then("ingestion bypasses the tripped primary feed and routes to {string}", function (backupUrl: string) {
  const ctx = getCtx(this as DenAcceptanceWorld);
  assert.ok(ctx.lastResult);
  assert.equal(ctx.primaryCalls, ctx.statusSequence.length, "Tripped primary must not be called again");
  assert.equal(ctx.lastResult.circuitTripped, true);
  assert.equal(ctx.lastResult.routedToBackup, true);
  assert.equal(ctx.lastResult.usedFeedUrl, backupUrl);
  assert.equal(ctx.lastResult.items.length, 1);
});
