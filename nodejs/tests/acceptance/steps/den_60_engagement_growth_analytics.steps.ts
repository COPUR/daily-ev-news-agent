import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  EngagementAnalyticsService,
  InMemoryEngagementIdempotencyStore,
  InMemoryEngagementOutbox,
  InMemoryEngagementStore,
  InMemoryRateLimitBucket,
  createDryRunEngagementFetchers,
} from "../../../src/services/engagementAnalytics/index.js";
import type { DenAcceptanceWorld } from "../support/world.js";

type Den60State = {
  rateLimitService: EngagementAnalyticsService | null;
  fetcherCalls: number;
  rateLimitError: Error | null;
  ingestService: EngagementAnalyticsService | null;
  firstResult: Record<string, unknown> | null;
  secondResult: Record<string, unknown> | null;
  outbox: InMemoryEngagementOutbox | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den60State>();

function getState(world: DenAcceptanceWorld): Den60State {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den60State = {
    rateLimitService: null,
    fetcherCalls: 0,
    rateLimitError: null,
    ingestService: null,
    firstResult: null,
    secondResult: null,
    outbox: null,
  };
  states.set(world, created);
  return created;
}

Given("the X engagement rate-limit bucket has capacity 1 per window", function () {
  const state = getState(this as DenAcceptanceWorld);
  const base = createDryRunEngagementFetchers();
  state.fetcherCalls = 0;
  state.rateLimitError = null;
  state.rateLimitService = new EngagementAnalyticsService(
    {
      ...base,
      x: {
        ...base.x,
        async fetchMetrics(arg: Parameters<typeof base.x.fetchMetrics>[0]) {
          state.fetcherCalls += 1;
          return base.x.fetchMetrics(arg);
        },
      },
    },
    {
      rateLimiter: new InMemoryRateLimitBucket(),
      store: new InMemoryEngagementStore(),
      idempotency: new InMemoryEngagementIdempotencyStore(),
      outbox: new InMemoryEngagementOutbox(),
      rateLimits: { x: { capacity: 1, windowSeconds: 900 } },
    },
  );
});

When("engagement ingestion runs twice for X within the same window", async function () {
  const state = getState(this as DenAcceptanceWorld);
  await state.rateLimitService!.ingest({
    idempotencyKey: "bdd-rl-1",
    platforms: ["x"],
    windowStart: "2026-12-01T00:00:00.000Z",
    windowEnd: "2026-12-13T00:00:00.000Z",
  });
  state.fetcherCalls = 0;
  try {
    await state.rateLimitService!.ingest({
      idempotencyKey: "bdd-rl-2",
      platforms: ["x"],
      windowStart: "2026-12-01T00:00:00.000Z",
      windowEnd: "2026-12-13T00:00:00.000Z",
    });
  } catch (err) {
    state.rateLimitError = err as Error;
  }
});

Then("the second run fails with rate limit exceeded without invoking the fetcher", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.rateLimitError);
  assert.match(state.rateLimitError.message, /rate limit/i);
  assert.equal(state.fetcherCalls, 0);
});

Given("dry-run metrics fetchers for x, youtube, tiktok, and instagram", function () {
  const state = getState(this as DenAcceptanceWorld);
  const base = createDryRunEngagementFetchers();
  state.fetcherCalls = 0;
  state.outbox = new InMemoryEngagementOutbox();
  const counted = Object.fromEntries(
    (["x", "youtube", "tiktok", "instagram"] as const).map((p) => [
      p,
      {
        ...base[p],
        async fetchMetrics(arg: Parameters<(typeof base)[typeof p]["fetchMetrics"]>[0]) {
          state.fetcherCalls += 1;
          return base[p].fetchMetrics(arg);
        },
      },
    ]),
  ) as typeof base;
  state.ingestService = new EngagementAnalyticsService(counted, {
    rateLimiter: new InMemoryRateLimitBucket(),
    store: new InMemoryEngagementStore(),
    idempotency: new InMemoryEngagementIdempotencyStore(),
    outbox: state.outbox,
  });
});

When("engagement ingestion runs twice with the same idempotencyKey", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const cmd = {
    idempotencyKey: "bdd-eng-1",
    windowStart: "2026-12-01T00:00:00.000Z",
    windowEnd: "2026-12-13T00:00:00.000Z",
  };
  state.firstResult = (await state.ingestService!.ingest(cmd)) as unknown as Record<string, unknown>;
  state.secondResult = (await state.ingestService!.ingest(cmd)) as unknown as Record<string, unknown>;
});

Then("metrics are persisted and aggregated into platform growth and weekly cohorts once", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.fetcherCalls, 4);
  assert.equal(state.firstResult?.deduplicated, false);
  assert.equal(state.secondResult?.deduplicated, true);
  const dash = state.firstResult?.dashboard as { platforms: unknown[]; cohorts: unknown[] };
  assert.equal(dash.platforms.length, 4);
  assert.ok(dash.cohorts.length >= 1);
});

Then("one CloudEvents outbox event is recorded for engagement.metrics.ingested.v1", function () {
  const state = getState(this as DenAcceptanceWorld);
  const events = state.outbox?.list() ?? [];
  assert.equal(events.length, 1);
  assert.equal(events[0].headers.ce_specversion, "1.0");
  assert.equal(events[0].headers.ce_type, "engagement.metrics.ingested.v1");
});
