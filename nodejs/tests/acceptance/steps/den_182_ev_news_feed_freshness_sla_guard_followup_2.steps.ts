import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  EvNewsFeedFreshnessSlaIdempotencyGuardService,
  FeedFreshnessSlaIdempotencyError,
  createInMemoryFreshnessSlaIdempotencyPorts,
  type IdempotentFreshDigestRequest,
  type IdempotentFreshDigestResult,
} from "../../../src/services/freshnessSlaIdempotencyGuard.js";

type Den182Ctx = {
  ports: ReturnType<typeof createInMemoryFreshnessSlaIdempotencyPorts>;
  service: EvNewsFeedFreshnessSlaIdempotencyGuardService;
  request: IdempotentFreshDigestRequest | null;
  firstResult: IdempotentFreshDigestResult | null;
  replayedResult: IdempotentFreshDigestResult | null;
  error: unknown;
  initialSelectedCount: number;
};

const contexts = new WeakMap<object, Den182Ctx>();

function getContext(world: object): Den182Ctx {
  const ctx = contexts.get(world);
  if (!ctx) {
    throw new Error("DEN-182 scenario context was not initialized");
  }
  return ctx;
}

Given("the DEN service domain follows choreography reference {string}", function (this: object, choreographyRef: string) {
  const refPath = path.resolve(process.cwd(), "..", choreographyRef);
  assert.ok(fs.existsSync(refPath), `Missing choreography reference: ${choreographyRef}`);
  const ports = createInMemoryFreshnessSlaIdempotencyPorts();
  const service = new EvNewsFeedFreshnessSlaIdempotencyGuardService(ports.store, ports.outbox, {
    freshnessWindowHours: 24,
    maxFutureSkewMinutes: 15,
    idempotencyTtlSeconds: 3600,
    now: () => new Date("2026-12-30T10:00:00.000Z"),
  });
  contexts.set(this, {
    ports,
    service,
    request: null,
    firstResult: null,
    replayedResult: null,
    error: null,
    initialSelectedCount: 0,
  });
});

When("a valid domain request for {string} is processed", async function (this: object, cardId: string) {
  const ctx = getContext(this);
  ctx.request = {
    idempotencyKey: `${cardId}-idem-1`,
    digestId: `${cardId}-digest-1`,
    articles: [
      {
        articleId: "fresh-1",
        title: "Megawatt EV Charging Station Opens",
        sourceUrl: "https://electrek.co/2026/12/30/megawatt-charging",
        publishedAt: "2026-12-30T06:00:00.000Z",
      },
      {
        articleId: "fresh-2",
        title: "Solid-State Cell Energy Density Milestone",
        sourceUrl: "https://insideevs.com/news/solid-state-density",
        publishedAt: "2026-12-30T08:30:00.000Z",
      },
    ],
  };
  ctx.firstResult = await ctx.service.validateAndSelectFreshDigestIdempotently(ctx.request);
  // Repeat identical request to verify idempotent replay with zero duplicate persistence/events
  ctx.replayedResult = await ctx.service.validateAndSelectFreshDigestIdempotently({
    ...ctx.request,
    idempotencyKey: `${cardId.toLowerCase()}-idem-1`,
  });
});

Then("the operation completes atomically and records an auditable outcome", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.firstResult);
  assert.ok(ctx.replayedResult);
  assert.equal(ctx.firstResult.replayed, false);
  assert.equal(ctx.replayedResult.replayed, true);
  assert.equal(ctx.firstResult.selectedCount, 2);
  assert.deepEqual(ctx.replayedResult.selectedArticleIds, ctx.firstResult.selectedArticleIds);
  assert.equal(ctx.replayedResult.payloadHash, ctx.firstResult.payloadHash);

  const selected = await ctx.ports.store.listSelectedArticles();
  assert.equal(selected.length, 2, "Idempotent replay must not duplicate selected articles");
  const audits = await ctx.ports.store.listAuditRecords();
  assert.equal(audits.length, 2);
  assert.equal(audits[0].outcome, "SELECTED");
  assert.equal(audits[1].outcome, "REPLAYED");
  const verifiedEvents = ctx.ports.outboxEvents().filter((e) => e.type === "den.news.freshness_sla.verified.v1");
  assert.equal(verifiedEvents.length, 1, "Idempotent replay must not emit duplicate verified outbox events");
});

Given("a malformed or out-of-policy request for {string}", async function (this: object, cardId: string) {
  const ports = createInMemoryFreshnessSlaIdempotencyPorts();
  const service = new EvNewsFeedFreshnessSlaIdempotencyGuardService(ports.store, ports.outbox, {
    freshnessWindowHours: 24,
    now: () => new Date("2026-12-30T10:00:00.000Z"),
  });
  contexts.set(this, {
    ports,
    service,
    request: {
      idempotencyKey: `${cardId}-stale-idem-1`,
      digestId: `${cardId}-stale-digest-1`,
      articles: [
        {
          articleId: "fresh-ok",
          title: "Fresh EV Article",
          sourceUrl: "https://electrek.co/2026/12/30/fresh",
          publishedAt: "2026-12-30T09:00:00.000Z",
        },
        {
          articleId: "stale-old",
          title: "Stale EV Article from Last Week",
          sourceUrl: "https://electrek.co/2026/12/20/stale",
          publishedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
    },
    firstResult: null,
    replayedResult: null,
    error: null,
    initialSelectedCount: (await ports.store.listSelectedArticles()).length,
  });
});

Given(
  "a conflicting freshness payload reuse for {string} idempotency key {string}",
  async function (this: object, cardId: string, idemKey: string) {
    const ports = createInMemoryFreshnessSlaIdempotencyPorts();
    const service = new EvNewsFeedFreshnessSlaIdempotencyGuardService(ports.store, ports.outbox, {
      freshnessWindowHours: 24,
      now: () => new Date("2026-12-30T10:00:00.000Z"),
    });
    await service.validateAndSelectFreshDigestIdempotently({
      idempotencyKey: idemKey,
      digestId: `${cardId}-orig-digest`,
      articles: [
        {
          articleId: "fresh-orig",
          title: "Original Fresh Story",
          sourceUrl: "https://electrek.co/2026/12/30/orig",
          publishedAt: "2026-12-30T09:00:00.000Z",
        },
      ],
    });
    contexts.set(this, {
      ports,
      service,
      request: {
        idempotencyKey: idemKey,
        digestId: `${cardId}-orig-digest`,
        articles: [
          {
            articleId: "fresh-tampered",
            title: "Different Story Same Key",
            sourceUrl: "https://electrek.co/2026/12/30/tampered",
            publishedAt: "2026-12-30T09:30:00.000Z",
          },
        ],
      },
      firstResult: null,
      replayedResult: null,
      error: null,
      initialSelectedCount: (await ports.store.listSelectedArticles()).length,
    });
  },
);

When("the DEN domain validates the request", async function (this: object) {
  const ctx = getContext(this);
  try {
    ctx.firstResult = await ctx.service.validateAndSelectFreshDigestIdempotently(ctx.request!);
  } catch (err) {
    ctx.error = err;
  }
});

Then("it fails closed with an explicit error and zero state corruption", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.error instanceof FeedFreshnessSlaIdempotencyError, "Expected explicit FeedFreshnessSlaIdempotencyError");
  assert.equal(ctx.error.code, "STALE_ARTICLE");
  const selected = await ctx.ports.store.listSelectedArticles();
  assert.equal(selected.length, ctx.initialSelectedCount, "Zero partial articles may be selected on failure");
  const telemetry = await ctx.ports.store.listSuppressionTelemetry();
  assert.equal(telemetry.length, 1);
  assert.equal(telemetry[0].reason, "STALE_ARTICLE");
  assert.equal(telemetry[0].articleId, "stale-old");
  assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.article.stale_suppressed.v1"));
});

Then(
  "it fails closed with freshness idempotency error {string} and zero state corruption",
  async function (this: object, expectedCode: string) {
    const ctx = getContext(this);
    assert.ok(ctx.error instanceof FeedFreshnessSlaIdempotencyError, "Expected explicit FeedFreshnessSlaIdempotencyError");
    assert.equal(ctx.error.code, expectedCode);
    const selected = await ctx.ports.store.listSelectedArticles();
    assert.equal(selected.length, ctx.initialSelectedCount, "Zero state mutation on conflicting key reuse");
    const telemetry = await ctx.ports.store.listSuppressionTelemetry();
    assert.equal(telemetry.length, 1);
    assert.equal(telemetry[0].reason, expectedCode);
    assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.article.stale_suppressed.v1"));
  },
);
