import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  EvNewsSourceDedupIdempotencyGuardService,
  SourceDedupIdempotencyError,
  createInMemorySourceDedupIdempotencyPorts,
  type IdempotentDigestPublishRequest,
  type IdempotentDigestPublishResult,
} from "../../../src/services/dedupEngine/sourceDedupIdempotencyGuard.js";

type Den179Ctx = {
  ports: ReturnType<typeof createInMemorySourceDedupIdempotencyPorts>;
  service: EvNewsSourceDedupIdempotencyGuardService;
  request: IdempotentDigestPublishRequest | null;
  firstResult: IdempotentDigestPublishResult | null;
  replayedResult: IdempotentDigestPublishResult | null;
  error: unknown;
  initialPublishedCount: number;
};

const contexts = new WeakMap<object, Den179Ctx>();

function getContext(world: object): Den179Ctx {
  const ctx = contexts.get(world);
  if (!ctx) {
    throw new Error("DEN-179 scenario context was not initialized");
  }
  return ctx;
}

Given("the DEN service domain follows choreography reference {string}", function (this: object, choreographyRef: string) {
  const refPath = path.resolve(process.cwd(), "..", choreographyRef);
  assert.ok(fs.existsSync(refPath), `Missing choreography reference: ${choreographyRef}`);
  const ports = createInMemorySourceDedupIdempotencyPorts();
  const service = new EvNewsSourceDedupIdempotencyGuardService(ports.store, ports.outbox, {
    verifiedDomains: ["electrek.co", "insideevs.com"],
    now: () => new Date("2026-12-30T10:00:00.000Z"),
  });
  contexts.set(this, {
    ports,
    service,
    request: null,
    firstResult: null,
    replayedResult: null,
    error: null,
    initialPublishedCount: 0,
  });
});

When("a valid domain request for {string} is processed", async function (this: object, cardId: string) {
  const ctx = getContext(this);
  ctx.request = {
    idempotencyKey: `${cardId}-idem-1`,
    digestId: `${cardId}-digest-1`,
    articles: [
      {
        articleId: "art-1",
        title: "Solid-State Battery Pilot Launches",
        sourceUrl: "https://electrek.co/2026/12/30/solid-state-pilot/?b=2&a=1&utm_source=rss",
      },
      {
        articleId: "art-2",
        title: "800V Charging Corridor Expands",
        sourceUrl: "https://insideevs.com/news/800v-corridor/",
      },
    ],
  };
  ctx.firstResult = await ctx.service.publishDigestIdempotently(ctx.request);
  // Repeat identical request (with different tracking param & reordered query params) to verify idempotency
  ctx.replayedResult = await ctx.service.publishDigestIdempotently({
    ...ctx.request,
    articles: [
      {
        articleId: "art-1",
        title: "Solid-State Battery Pilot Launches",
        sourceUrl: "https://electrek.co./2026/12/30/solid-state-pilot?a=1&b=2&fbclid=xyz",
      },
      {
        articleId: "art-2",
        title: "800V Charging Corridor Expands",
        sourceUrl: "https://insideevs.com/news/800v-corridor",
      },
    ],
  });
});

Then("the operation completes atomically and records an auditable outcome", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.firstResult);
  assert.ok(ctx.replayedResult);
  assert.equal(ctx.firstResult.replayed, false);
  assert.equal(ctx.replayedResult.replayed, true);
  assert.equal(ctx.firstResult.publishedCount, 2);
  assert.deepEqual(ctx.replayedResult.canonicalUrls, ctx.firstResult.canonicalUrls);
  assert.equal(ctx.replayedResult.payloadHash, ctx.firstResult.payloadHash);

  const published = await ctx.ports.store.listPublishedUrls();
  assert.equal(published.length, 2, "Idempotent replay must not duplicate published URLs");
  const audits = await ctx.ports.store.listAuditRecords();
  assert.equal(audits.length, 2);
  assert.equal(audits[0].outcome, "PUBLISHED");
  assert.equal(audits[1].outcome, "REPLAYED");
  const verifiedEvents = ctx.ports.outboxEvents().filter((e) => e.type === "den.news.digest.verified.v1");
  assert.equal(verifiedEvents.length, 1, "Idempotent replay must not emit duplicate verified outbox events");
});

Given("a malformed or out-of-policy request for {string}", async function (this: object, cardId: string) {
  const ports = createInMemorySourceDedupIdempotencyPorts();
  const service = new EvNewsSourceDedupIdempotencyGuardService(ports.store, ports.outbox, {
    verifiedDomains: ["electrek.co", "insideevs.com"],
    now: () => new Date("2026-12-30T10:00:00.000Z"),
  });
  contexts.set(this, {
    ports,
    service,
    request: {
      idempotencyKey: `${cardId}-bad-idem-1`,
      digestId: `${cardId}-bad-digest-1`,
      articles: [
        {
          articleId: "art-good",
          title: "Valid EV Story",
          sourceUrl: "https://electrek.co/2026/12/30/valid-story",
        },
        {
          articleId: "art-bad",
          title: "Unverified Source Story",
          sourceUrl: "https://untrusted-spam.example/fake-news",
        },
      ],
    },
    firstResult: null,
    replayedResult: null,
    error: null,
    initialPublishedCount: (await ports.store.listPublishedUrls()).length,
  });
});

Given(
  "a conflicting payload reuse for {string} idempotency key {string}",
  async function (this: object, cardId: string, idemKey: string) {
    const ports = createInMemorySourceDedupIdempotencyPorts();
    const service = new EvNewsSourceDedupIdempotencyGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co", "insideevs.com"],
      now: () => new Date("2026-12-30T10:00:00.000Z"),
    });
    await service.publishDigestIdempotently({
      idempotencyKey: idemKey,
      digestId: `${cardId}-orig-digest`,
      articles: [
        {
          articleId: "art-orig",
          title: "Original Story",
          sourceUrl: "https://electrek.co/2026/12/30/original",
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
            articleId: "art-tampered",
            title: "Different Story Same Key",
            sourceUrl: "https://electrek.co/2026/12/30/different",
          },
        ],
      },
      firstResult: null,
      replayedResult: null,
      error: null,
      initialPublishedCount: (await ports.store.listPublishedUrls()).length,
    });
  },
);

When("the DEN domain validates the request", async function (this: object) {
  const ctx = getContext(this);
  try {
    ctx.firstResult = await ctx.service.publishDigestIdempotently(ctx.request!);
  } catch (err) {
    ctx.error = err;
  }
});

Then("it fails closed with an explicit error and zero state corruption", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.error instanceof SourceDedupIdempotencyError, "Expected explicit SourceDedupIdempotencyError");
  assert.equal(ctx.error.code, "UNVERIFIED_SOURCE_URL");
  const published = await ctx.ports.store.listPublishedUrls();
  assert.equal(published.length, ctx.initialPublishedCount, "Zero partial articles may be published on failure");
  const quarantined = await ctx.ports.store.listQuarantinedCitations();
  assert.equal(quarantined.length, 1);
  assert.equal(quarantined[0].reason, "UNVERIFIED_SOURCE_URL");
  assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.source.quarantined.v1"));
});

Then(
  "it fails closed with idempotency error {string} and zero state corruption",
  async function (this: object, expectedCode: string) {
    const ctx = getContext(this);
    assert.ok(ctx.error instanceof SourceDedupIdempotencyError, "Expected explicit SourceDedupIdempotencyError");
    assert.equal(ctx.error.code, expectedCode);
    const published = await ctx.ports.store.listPublishedUrls();
    assert.equal(published.length, ctx.initialPublishedCount, "Zero state mutation on conflicting key reuse");
    const quarantined = await ctx.ports.store.listQuarantinedCitations();
    assert.equal(quarantined.length, 1);
    assert.equal(quarantined[0].reason, expectedCode);
    assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.source.quarantined.v1"));
  },
);
