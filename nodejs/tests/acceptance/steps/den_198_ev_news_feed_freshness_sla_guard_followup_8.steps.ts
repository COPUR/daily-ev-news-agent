import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  EvNewsFeedFreshnessSlaConcurrencyGuardService,
  FeedFreshnessSlaConcurrencyError,
  createInMemoryFreshnessSlaConcurrencyPorts,
  type ConcurrentBatchEvaluationResult,
  type ConcurrentFreshDigestRequest,
  type ConcurrentFreshDigestResult,
} from "../../../src/services/freshnessSlaConcurrencyGuard.js";

type Den198Ctx = {
  nowMs: number;
  ports: ReturnType<typeof createInMemoryFreshnessSlaConcurrencyPorts>;
  service: EvNewsFeedFreshnessSlaConcurrencyGuardService;
  request: ConcurrentFreshDigestRequest | null;
  result: ConcurrentFreshDigestResult | null;
  error: unknown;
  versionConflictError: unknown;
  fencingError: unknown;
  initialSelectedCount: number;
  committedDigestId: string | null;
  committedVersion: number;
  staleFencingToken: number;
  batchRequests: ConcurrentFreshDigestRequest[];
  batchResult: ConcurrentBatchEvaluationResult | null;
  maxInFlight: number;
};

const contexts = new WeakMap<object, Den198Ctx>();

function getContext(world: object): Den198Ctx {
  const ctx = contexts.get(world);
  if (!ctx) {
    throw new Error("DEN-198 scenario context was not initialized");
  }
  return ctx;
}

function createScenarioContext(maxInFlight = 4): Den198Ctx {
  let nowMs = Date.parse("2026-12-30T12:45:00.000Z");
  const ports = createInMemoryFreshnessSlaConcurrencyPorts();
  const service = new EvNewsFeedFreshnessSlaConcurrencyGuardService(ports.store, ports.outbox, {
    freshnessWindowHours: 24,
    maxFutureSkewMinutes: 15,
    leaseTtlMs: 30_000,
    maxInFlight,
    maxRetries: 2,
    now: () => new Date(nowMs),
  });
  return {
    get nowMs() {
      return nowMs;
    },
    set nowMs(value: number) {
      nowMs = value;
    },
    ports,
    service,
    request: null,
    result: null,
    error: null,
    versionConflictError: null,
    fencingError: null,
    initialSelectedCount: 0,
    committedDigestId: null,
    committedVersion: 0,
    staleFencingToken: 0,
    batchRequests: [],
    batchResult: null,
    maxInFlight,
  };
}

Given("the DEN service domain follows choreography reference {string}", function (this: object, choreographyRef: string) {
  const refPath = path.resolve(process.cwd(), "..", choreographyRef);
  assert.ok(fs.existsSync(refPath), `Missing choreography reference: ${choreographyRef}`);
  contexts.set(this, createScenarioContext());
});

When("a valid domain request for {string} is processed", async function (this: object, cardId: string) {
  const ctx = getContext(this);
  ctx.request = {
    digestId: `${cardId.toLowerCase()}-digest-1`,
    actorRole: "ingestion-worker",
    workerId: "worker-alpha",
    correlationId: `${cardId}-corr-1`,
    articles: [
      {
        articleId: "fresh-ev-1",
        title: "Solid-State EV Battery Plant Reaches Commercial Output",
        sourceUrl: "https://electrek.co/2026/12/30/solid-state-output",
        publishedAt: "2026-12-30T08:00:00.000Z",
      },
      {
        articleId: "fresh-ev-2",
        title: "Megawatt Fleet Charging Corridor Opens Across Europe",
        sourceUrl: "https://insideevs.com/news/megawatt-corridor",
        publishedAt: "2026-12-30T11:30:00.000Z",
      },
    ],
  };
  ctx.result = await ctx.service.evaluateAndSelectFreshDigest(ctx.request);
});

Then("the operation completes atomically and records an auditable outcome", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.result);
  assert.equal(ctx.result.state, "SELECTED");
  assert.equal(ctx.result.selectedCount, 2);
  assert.equal(ctx.result.version, 1);
  assert.ok(ctx.result.fencingToken >= 1);

  const selected = await ctx.ports.store.listSelectedArticles();
  assert.equal(selected.length, 2);

  const digest = await ctx.ports.store.findDigestById(ctx.result.digestId);
  assert.ok(digest);
  assert.equal(digest.version, 1);
  assert.equal(digest.lastFencingToken, ctx.result.fencingToken);
  assert.equal(digest.state, "SELECTED");

  const activeLease = await ctx.ports.store.getLease(ctx.result.digestId);
  assert.equal(activeLease, null, "Lease must be released after atomic commit");

  const eventTypes = ctx.ports.outboxEvents().map((event) => event.type);
  assert.ok(eventTypes.includes("den.news.freshness_sla.lease_acquired.v1"));
  assert.ok(eventTypes.includes("den.news.freshness_sla.concurrent_selected.v1"));
  assert.ok(eventTypes.includes("den.news.freshness_sla.lease_released.v1"));
});

Given("a malformed or out-of-policy request for {string}", async function (this: object, cardId: string) {
  const ctx = createScenarioContext();
  ctx.initialSelectedCount = (await ctx.ports.store.listSelectedArticles()).length;
  ctx.request = {
    digestId: `${cardId.toLowerCase()}-stale-digest`,
    actorRole: "ingestion-worker",
    workerId: "worker-beta",
    correlationId: `${cardId}-stale-corr`,
    articles: [
      {
        articleId: "fresh-ok-1",
        title: "Fresh EV Charging Expansion",
        sourceUrl: "https://electrek.co/2026/12/30/fresh-expansion",
        publishedAt: "2026-12-30T10:00:00.000Z",
      },
      {
        articleId: "stale-old-1",
        title: "Stale EV Recall Archive",
        sourceUrl: "https://electrek.co/2026/12/20/stale-archive",
        publishedAt: "2026-12-20T00:00:00.000Z",
      },
    ],
  };
  contexts.set(this, ctx);
});

When("the DEN domain validates the request", async function (this: object) {
  const ctx = getContext(this);
  try {
    ctx.result = await ctx.service.evaluateAndSelectFreshDigest(ctx.request!);
  } catch (err) {
    ctx.error = err;
  }
});

Then("it fails closed with an explicit error and zero state corruption", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.error instanceof FeedFreshnessSlaConcurrencyError, "Expected FeedFreshnessSlaConcurrencyError");
  assert.equal(ctx.error.code, "STALE_ARTICLE");

  const selected = await ctx.ports.store.listSelectedArticles();
  assert.equal(selected.length, ctx.initialSelectedCount, "Zero partial articles may be selected on failure");

  const telemetry = await ctx.ports.store.listSuppressionTelemetry();
  assert.equal(telemetry.length, 1);
  assert.equal(telemetry[0].reason, "STALE_ARTICLE");
  assert.equal(telemetry[0].articleId, "stale-old-1");

  const lease = await ctx.ports.store.getLease(ctx.request!.digestId);
  assert.equal(lease, null, "Lease must be released on fail-closed validation");
  assert.ok(ctx.ports.outboxEvents().some((event) => event.type === "den.news.article.stale_suppressed.v1"));
});

Given(
  "a committed freshness-verified digest for {string} with an active fencing token",
  async function (this: object, cardId: string) {
    const ctx = createScenarioContext();
    const digestId = `${cardId.toLowerCase()}-concurrent-digest`;
    const initial = await ctx.service.evaluateAndSelectFreshDigest({
      digestId,
      actorRole: "ingestion-worker",
      workerId: "worker-1",
      correlationId: `${cardId}-init`,
      articles: [
        {
          articleId: "fresh-v1-1",
          title: "Initial Fresh EV Battery Story",
          sourceUrl: "https://electrek.co/2026/12/30/initial-battery",
          publishedAt: "2026-12-30T11:00:00.000Z",
        },
      ],
    });

    // Worker-2 acquires a lease and receives a fencing token, then stalls while the lease expires.
    const stalledLease = await ctx.service.acquireDigestLease({
      digestId,
      workerId: "worker-stalled",
      actorRole: "ingestion-worker",
      correlationId: `${cardId}-stalled-lease`,
    });

    // Advance clock beyond lease TTL so Worker-3 takes over with a strictly higher fencing token.
    ctx.nowMs += 45_000;
    const upgraded = await ctx.service.evaluateAndSelectFreshDigest({
      digestId,
      actorRole: "ingestion-worker",
      workerId: "worker-3",
      expectedVersion: initial.version,
      correlationId: `${cardId}-v2`,
      articles: [
        {
          articleId: "fresh-v2-1",
          title: "Updated Fresh EV Charging Tariff Story",
          sourceUrl: "https://electrek.co/2026/12/30/updated-tariff",
          publishedAt: "2026-12-30T11:30:00.000Z",
        },
      ],
    });

    ctx.committedDigestId = digestId;
    ctx.committedVersion = upgraded.version;
    ctx.staleFencingToken = stalledLease.fencingToken;
    ctx.initialSelectedCount = (await ctx.ports.store.listSelectedArticles()).length;
    contexts.set(this, ctx);
  },
);

When(
  "a concurrent worker submits a stale version or expired fencing token for {string}",
  async function (this: object, cardId: string) {
    const ctx = getContext(this);
    try {
      await ctx.service.evaluateAndSelectFreshDigest({
        digestId: ctx.committedDigestId!,
        actorRole: "ingestion-worker",
        workerId: "worker-stale-version",
        expectedVersion: 1,
        correlationId: `${cardId}-stale-ver`,
        articles: [
          {
            articleId: "fresh-conflict-1",
            title: "Conflicting Version Write",
            sourceUrl: "https://electrek.co/2026/12/30/conflict-ver",
            publishedAt: "2026-12-30T12:00:00.000Z",
          },
        ],
      });
    } catch (err) {
      ctx.versionConflictError = err;
    }

    try {
      await ctx.service.evaluateAndSelectFreshDigest({
        digestId: ctx.committedDigestId!,
        actorRole: "ingestion-worker",
        workerId: "worker-stalled",
        expectedVersion: ctx.committedVersion,
        fencingToken: ctx.staleFencingToken,
        correlationId: `${cardId}-stale-fence`,
        articles: [
          {
            articleId: "fresh-zombie-1",
            title: "Zombie Worker Write With Stale Fence",
            sourceUrl: "https://electrek.co/2026/12/30/zombie-fence",
            publishedAt: "2026-12-30T12:05:00.000Z",
          },
        ],
      });
    } catch (err) {
      ctx.fencingError = err;
    }
  },
);

Then(
  "it fails closed with concurrency error {string} and {string} with zero state corruption",
  async function (this: object, expectedVersionErr: string, expectedFenceErr: string) {
    const ctx = getContext(this);
    assert.ok(ctx.versionConflictError instanceof FeedFreshnessSlaConcurrencyError);
    assert.equal(ctx.versionConflictError.code, expectedVersionErr);

    assert.ok(ctx.fencingError instanceof FeedFreshnessSlaConcurrencyError);
    assert.equal(ctx.fencingError.code, expectedFenceErr);

    const digest = await ctx.ports.store.findDigestById(ctx.committedDigestId!);
    assert.ok(digest);
    assert.equal(digest.version, ctx.committedVersion);
    assert.deepEqual(digest.articleIds, ["fresh-v2-1"]);

    const selected = await ctx.ports.store.listSelectedArticles();
    assert.equal(selected.length, ctx.initialSelectedCount);

    const conflictEvents = ctx.ports
      .outboxEvents()
      .filter((event) => event.type === "den.news.freshness_sla.concurrency_conflict.v1");
    assert.ok(conflictEvents.length >= 2);
  },
);

Given(
  "a mixed concurrent batch of fresh and stale digests for {string} with max in-flight {int}",
  function (this: object, cardId: string, maxInFlight: number) {
    const ctx = createScenarioContext(maxInFlight);
    ctx.batchRequests = [
      {
        digestId: `${cardId.toLowerCase()}-batch-1`,
        actorRole: "ingestion-worker",
        workerId: "batch-w1",
        correlationId: `${cardId}-b1`,
        articles: [
          {
            articleId: "b1-fresh",
            title: "EV Grid Storage Milestone",
            sourceUrl: "https://electrek.co/2026/12/30/b1",
            publishedAt: "2026-12-30T11:00:00.000Z",
          },
        ],
      },
      {
        digestId: `${cardId.toLowerCase()}-batch-2`,
        actorRole: "ingestion-worker",
        workerId: "batch-w2",
        correlationId: `${cardId}-b2`,
        articles: [
          {
            articleId: "b2-stale",
            title: "Outdated EV Article",
            sourceUrl: "https://electrek.co/2026/12/15/b2",
            publishedAt: "2026-12-15T00:00:00.000Z",
          },
        ],
      },
      {
        digestId: `${cardId.toLowerCase()}-batch-3`,
        actorRole: "ingestion-worker",
        workerId: "batch-w3",
        correlationId: `${cardId}-b3`,
        articles: [
          {
            articleId: "b3-fresh",
            title: "Fast Charging Interoperability Pact",
            sourceUrl: "https://insideevs.com/2026/12/30/b3",
            publishedAt: "2026-12-30T12:00:00.000Z",
          },
        ],
      },
      {
        digestId: `${cardId.toLowerCase()}-batch-4`,
        actorRole: "ingestion-worker",
        workerId: "batch-w4",
        correlationId: `${cardId}-b4`,
        articles: [
          {
            articleId: "b4-fresh",
            title: "Next-Gen LFP Cell Energy Density Record",
            sourceUrl: "https://insideevs.com/2026/12/30/b4",
            publishedAt: "2026-12-30T12:15:00.000Z",
          },
        ],
      },
    ];
    contexts.set(this, ctx);
  },
);

When("the DEN concurrency guard evaluates the batch concurrently", async function (this: object) {
  const ctx = getContext(this);
  ctx.batchResult = await ctx.service.evaluateBatchConcurrently(ctx.batchRequests);
});

Then(
  "peak in-flight concurrency never exceeds {int} and fresh digests commit while stale digests are suppressed",
  async function (this: object, limit: number) {
    const ctx = getContext(this);
    assert.ok(ctx.batchResult);
    assert.ok(ctx.batchResult.peakInFlight >= 1);
    assert.ok(ctx.batchResult.peakInFlight <= limit);
    assert.equal(ctx.batchResult.succeededCount, 3);
    assert.equal(ctx.batchResult.failedCount, 1);

    const failed = ctx.batchResult.outcomes.find((outcome) => outcome.status === "rejected");
    assert.ok(failed && failed.status === "rejected");
    assert.equal(failed.errorCode, "STALE_ARTICLE");

    const selected = await ctx.ports.store.listSelectedArticles();
    assert.equal(selected.length, 3);
    const telemetry = await ctx.ports.store.listSuppressionTelemetry();
    assert.equal(telemetry.length, 1);
    assert.equal(telemetry[0].articleId, "b2-stale");
  },
);
