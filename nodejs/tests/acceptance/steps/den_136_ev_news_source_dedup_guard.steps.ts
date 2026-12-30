import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  EvNewsSourceDedupGuardService,
  SourceDedupGuardError,
  createInMemorySourceDedupGuardPorts,
  type DigestPublishRequest,
  type DigestPublishResult,
} from "../../../src/services/dedupEngine/sourceDedupGuard.js";

type Den136Ctx = {
  ports: ReturnType<typeof createInMemorySourceDedupGuardPorts>;
  service: EvNewsSourceDedupGuardService;
  request: DigestPublishRequest | null;
  result: DigestPublishResult | null;
  error: unknown;
  initialPublishedCount: number;
};

const contexts = new WeakMap<object, Den136Ctx>();

function getContext(world: object): Den136Ctx {
  const ctx = contexts.get(world);
  if (!ctx) {
    throw new Error("DEN-136 scenario context was not initialized");
  }
  return ctx;
}

Given("the DEN service domain follows choreography reference {string}", function (this: object, choreographyRef: string) {
  const refPath = path.resolve(process.cwd(), "..", choreographyRef);
  assert.ok(fs.existsSync(refPath), `Missing choreography reference: ${choreographyRef}`);
  const ports = createInMemorySourceDedupGuardPorts();
  const service = new EvNewsSourceDedupGuardService(ports.store, ports.outbox, {
    verifiedDomains: ["electrek.co", "insideevs.com"],
  });
  contexts.set(this, {
    ports,
    service,
    request: null,
    result: null,
    error: null,
    initialPublishedCount: 0,
  });
});

When("a valid domain request for {string} is processed", async function (this: object, cardId: string) {
  const ctx = getContext(this);
  ctx.request = {
    digestId: `${cardId}-digest-1`,
    articles: [
      {
        articleId: "art-1",
        title: "Solid-State Battery Pilot Launches",
        sourceUrl: "https://electrek.co/2026/12/29/solid-state-pilot/?utm_source=rss",
      },
      {
        articleId: "art-2",
        title: "800V Charging Corridor Expands",
        sourceUrl: "https://insideevs.com/news/800v-corridor/",
      },
    ],
  };
  ctx.result = await ctx.service.publishVerifiedDigest(ctx.request);
});

Then("the operation completes atomically and records an auditable outcome", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.result);
  assert.equal(ctx.result.publishedCount, 2);
  const published = await ctx.ports.store.listPublishedUrls();
  assert.equal(published.length, 2);
  const audits = await ctx.ports.store.listAuditRecords();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].outcome, "PUBLISHED");
  assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.digest.verified.v1"));
});

Given("a malformed or out-of-policy request for {string}", async function (this: object, cardId: string) {
  const ports = createInMemorySourceDedupGuardPorts();
  const service = new EvNewsSourceDedupGuardService(ports.store, ports.outbox, {
    verifiedDomains: ["electrek.co", "insideevs.com"],
  });
  contexts.set(this, {
    ports,
    service,
    request: {
      digestId: `${cardId}-bad-digest-1`,
      articles: [
        {
          articleId: "art-good",
          title: "Valid EV Story",
          sourceUrl: "https://electrek.co/2026/12/29/valid-story",
        },
        {
          articleId: "art-bad",
          title: "Unverified Source Story",
          sourceUrl: "https://untrusted-spam.example/fake-news",
        },
      ],
    },
    result: null,
    error: null,
    initialPublishedCount: (await ports.store.listPublishedUrls()).length,
  });
});

Given(
  "an in-batch duplicate digest request for {string} with reordered query parameters",
  async function (this: object, cardId: string) {
    const ports = createInMemorySourceDedupGuardPorts();
    const service = new EvNewsSourceDedupGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co", "insideevs.com"],
    });
    contexts.set(this, {
      ports,
      service,
      request: {
        digestId: `${cardId}-dup-digest-1`,
        articles: [
          {
            articleId: "art-orig",
            title: "Battery Story",
            sourceUrl: "https://electrek.co./2026/12/29/battery/?b=2&a=1&utm_source=feed",
          },
          {
            articleId: "art-dup",
            title: "Battery Story Duplicate",
            sourceUrl: "https://electrek.co/2026/12/29/battery?a=1&b=2&fbclid=xyz",
          },
        ],
      },
      result: null,
      error: null,
      initialPublishedCount: (await ports.store.listPublishedUrls()).length,
    });
  },
);

When("the DEN domain validates the request", async function (this: object) {
  const ctx = getContext(this);
  try {
    ctx.result = await ctx.service.publishVerifiedDigest(ctx.request!);
  } catch (err) {
    ctx.error = err;
  }
});

Then("it fails closed with an explicit error and zero state corruption", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.error instanceof SourceDedupGuardError, "Expected explicit SourceDedupGuardError");
  assert.equal(ctx.error.code, "UNVERIFIED_SOURCE_URL");
  const published = await ctx.ports.store.listPublishedUrls();
  assert.equal(published.length, ctx.initialPublishedCount, "Zero partial articles may be published on failure");
  const quarantined = await ctx.ports.store.listQuarantinedCitations();
  assert.equal(quarantined.length, 1);
  assert.equal(quarantined[0].reason, "UNVERIFIED_SOURCE_URL");
  assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.source.quarantined.v1"));
});

Then(
  "it fails closed with error code {string} and zero state corruption",
  async function (this: object, expectedCode: string) {
    const ctx = getContext(this);
    assert.ok(ctx.error instanceof SourceDedupGuardError, "Expected explicit SourceDedupGuardError");
    assert.equal(ctx.error.code, expectedCode);
    const published = await ctx.ports.store.listPublishedUrls();
    assert.equal(published.length, ctx.initialPublishedCount, "Zero partial articles may be published on failure");
    const quarantined = await ctx.ports.store.listQuarantinedCitations();
    assert.equal(quarantined.length, 1);
    assert.equal(quarantined[0].reason, expectedCode);
    assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.source.quarantined.v1"));
  },
);
