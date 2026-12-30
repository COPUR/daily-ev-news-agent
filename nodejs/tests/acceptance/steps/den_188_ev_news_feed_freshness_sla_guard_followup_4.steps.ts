import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  EvNewsFeedFreshnessSlaAuditTrailGuardService,
  FeedFreshnessSlaAuditError,
  createInMemoryFreshnessSlaAuditPorts,
  type AuditedFreshDigestRequest,
  type AuditedFreshDigestResult,
} from "../../../src/services/freshnessSlaAuditTrailGuard.js";

type Den188Ctx = {
  ports: ReturnType<typeof createInMemoryFreshnessSlaAuditPorts>;
  service: EvNewsFeedFreshnessSlaAuditTrailGuardService;
  request: AuditedFreshDigestRequest | null;
  result: AuditedFreshDigestResult | null;
  error: unknown;
  initialSelectedCount: number;
  publishedDigestId: string | null;
};

const contexts = new WeakMap<object, Den188Ctx>();

function getContext(world: object): Den188Ctx {
  const ctx = contexts.get(world);
  if (!ctx) {
    throw new Error("DEN-188 scenario context was not initialized");
  }
  return ctx;
}

Given("the DEN service domain follows choreography reference {string}", function (this: object, choreographyRef: string) {
  const refPath = path.resolve(process.cwd(), "..", choreographyRef);
  assert.ok(fs.existsSync(refPath), `Missing choreography reference: ${choreographyRef}`);
  const ports = createInMemoryFreshnessSlaAuditPorts();
  const service = new EvNewsFeedFreshnessSlaAuditTrailGuardService(ports.store, ports.outbox, {
    freshnessWindowHours: 24,
    maxFutureSkewMinutes: 15,
    now: () => new Date("2026-12-30T12:45:00.000Z"),
  });
  contexts.set(this, {
    ports,
    service,
    request: null,
    result: null,
    error: null,
    initialSelectedCount: 0,
    publishedDigestId: null,
  });
});

When("a valid domain request for {string} is processed", async function (this: object, cardId: string) {
  const ctx = getContext(this);
  ctx.request = {
    digestId: `${cardId.toLowerCase()}-digest-1`,
    actorRole: "ingestion-worker",
    correlationId: `${cardId}-corr-1`,
    articles: [
      {
        articleId: "fresh-ev-1",
        title: "Solid-State EV Battery Factory Opens",
        sourceUrl: "https://electrek.co/2026/12/30/solid-state-factory",
        publishedAt: "2026-12-30T08:00:00.000Z",
      },
      {
        articleId: "fresh-ev-2",
        title: "Megawatt Charging Standard Ratified",
        sourceUrl: "https://insideevs.com/news/megawatt-standard",
        publishedAt: "2026-12-30T11:30:00.000Z",
      },
    ],
  };
  ctx.result = await ctx.service.evaluateAndAuditFreshDigest(ctx.request);
  await ctx.service.transitionDigestState({
    digestId: ctx.result.digestId,
    targetState: "PUBLISHED",
    actorRole: "owner",
    correlationId: `${cardId}-corr-2`,
    justification: "Owner approved freshness-verified EV news digest",
  });
});

Then("the operation completes atomically and records an auditable outcome", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.result);
  assert.equal(ctx.result.state, "SELECTED");
  assert.equal(ctx.result.selectedCount, 2);

  const selected = await ctx.ports.store.listSelectedArticles();
  assert.equal(selected.length, 2);
  const digest = await ctx.ports.store.findDigestById(ctx.result.digestId);
  assert.ok(digest);
  assert.equal(digest.state, "PUBLISHED");

  const trail = await ctx.ports.store.listAuditEntries();
  assert.equal(trail.length, 2);
  assert.equal(trail[0].fromState, "EVALUATING");
  assert.equal(trail[0].toState, "SELECTED");
  assert.equal(trail[1].fromState, "SELECTED");
  assert.equal(trail[1].toState, "PUBLISHED");
  assert.equal(trail[1].prevHash, trail[0].entryHash);

  const integrity = await ctx.service.verifyAuditChain();
  assert.equal(integrity.valid, true);
  assert.equal(integrity.checkedCount, 2);

  const eventTypes = ctx.ports.outboxEvents().map((e) => e.type);
  assert.ok(eventTypes.includes("den.news.freshness_sla.audit_selected.v1"));
  assert.ok(eventTypes.includes("den.news.freshness_sla.state_transitioned.v1"));
});

Given("a malformed or out-of-policy request for {string}", async function (this: object, cardId: string) {
  const ports = createInMemoryFreshnessSlaAuditPorts();
  const service = new EvNewsFeedFreshnessSlaAuditTrailGuardService(ports.store, ports.outbox, {
    freshnessWindowHours: 24,
    maxFutureSkewMinutes: 15,
    now: () => new Date("2026-12-30T12:45:00.000Z"),
  });
  contexts.set(this, {
    ports,
    service,
    request: {
      digestId: `${cardId.toLowerCase()}-stale-digest`,
      actorRole: "ingestion-worker",
      correlationId: `${cardId}-stale-corr`,
      articles: [
        {
          articleId: "fresh-ok-1",
          title: "Fresh EV Article",
          sourceUrl: "https://electrek.co/2026/12/30/fresh",
          publishedAt: "2026-12-30T10:00:00.000Z",
        },
        {
          articleId: "stale-old-1",
          title: "Stale EV Article",
          sourceUrl: "https://electrek.co/2026/12/20/stale",
          publishedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
    },
    result: null,
    error: null,
    initialSelectedCount: (await ports.store.listSelectedArticles()).length,
    publishedDigestId: null,
  });
});

When("the DEN domain validates the request", async function (this: object) {
  const ctx = getContext(this);
  try {
    ctx.result = await ctx.service.evaluateAndAuditFreshDigest(ctx.request!);
  } catch (err) {
    ctx.error = err;
  }
});

Then("it fails closed with an explicit error and zero state corruption", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.error instanceof FeedFreshnessSlaAuditError, "Expected explicit FeedFreshnessSlaAuditError");
  assert.equal(ctx.error.code, "STALE_ARTICLE");

  const selected = await ctx.ports.store.listSelectedArticles();
  assert.equal(selected.length, ctx.initialSelectedCount, "Zero partial articles may be selected on failure");

  const telemetry = await ctx.ports.store.listSuppressionTelemetry();
  assert.equal(telemetry.length, 1);
  assert.equal(telemetry[0].reason, "STALE_ARTICLE");
  assert.equal(telemetry[0].articleId, "stale-old-1");

  const integrity = await ctx.service.verifyAuditChain();
  assert.equal(integrity.valid, true);
  assert.equal(integrity.checkedCount, 1);
  assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.article.stale_suppressed.v1"));
});

Given("a published freshness-verified digest for {string}", async function (this: object, cardId: string) {
  const ports = createInMemoryFreshnessSlaAuditPorts();
  const service = new EvNewsFeedFreshnessSlaAuditTrailGuardService(ports.store, ports.outbox, {
    freshnessWindowHours: 24,
    now: () => new Date("2026-12-30T12:45:00.000Z"),
  });
  const digestId = `${cardId.toLowerCase()}-published-digest`;
  await service.evaluateAndAuditFreshDigest({
    digestId,
    actorRole: "ingestion-worker",
    correlationId: `${cardId}-pub-1`,
    articles: [
      {
        articleId: "fresh-pub-1",
        title: "EV Charging Tariff Update",
        sourceUrl: "https://electrek.co/2026/12/30/tariff",
        publishedAt: "2026-12-30T11:00:00.000Z",
      },
    ],
  });
  await service.transitionDigestState({
    digestId,
    targetState: "PUBLISHED",
    actorRole: "owner",
    correlationId: `${cardId}-pub-2`,
    justification: "Owner approved published digest",
  });
  contexts.set(this, {
    ports,
    service,
    request: null,
    result: null,
    error: null,
    initialSelectedCount: (await ports.store.listSelectedArticles()).length,
    publishedDigestId: digestId,
  });
});

When("an invalid freshness SLA state transition is attempted for {string}", async function (this: object, cardId: string) {
  const ctx = getContext(this);
  try {
    await ctx.service.transitionDigestState({
      digestId: ctx.publishedDigestId!,
      targetState: "SUPPRESSED",
      actorRole: "ingestion-worker",
      correlationId: `${cardId}-illegal-transition`,
      justification: "Attempt illegal reverse transition after publish",
    });
  } catch (err) {
    ctx.error = err;
  }
});

Then(
  "it fails closed with freshness audit error {string} and preserves an intact hash-chained audit trail",
  async function (this: object, expectedCode: string) {
    const ctx = getContext(this);
    assert.ok(ctx.error instanceof FeedFreshnessSlaAuditError, "Expected explicit FeedFreshnessSlaAuditError");
    assert.equal(ctx.error.code, expectedCode);
    const digest = await ctx.ports.store.findDigestById(ctx.publishedDigestId!);
    assert.ok(digest);
    assert.equal(digest.state, "PUBLISHED", "Digest state must remain unchanged on invalid transition");
    const integrity = await ctx.service.verifyAuditChain();
    assert.equal(integrity.valid, true);
    assert.equal(integrity.checkedCount, 2);
  },
);
