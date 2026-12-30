import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  EvNewsSourceDedupAuditTrailGuardService,
  SourceDedupAuditError,
  createInMemorySourceDedupAuditPorts,
  type AuditedSourceSubmissionRequest,
  type AuditedSourceSubmissionResult,
} from "../../../src/services/dedupEngine/sourceDedupAuditTrailGuard.js";

type Den185Ctx = {
  ports: ReturnType<typeof createInMemorySourceDedupAuditPorts>;
  service: EvNewsSourceDedupAuditTrailGuardService;
  request: AuditedSourceSubmissionRequest | null;
  result: AuditedSourceSubmissionResult | null;
  error: unknown;
  initialAdmittedCount: number;
  verifiedArticleId: string | null;
};

const contexts = new WeakMap<object, Den185Ctx>();

function getContext(world: object): Den185Ctx {
  const ctx = contexts.get(world);
  if (!ctx) {
    throw new Error("DEN-185 scenario context was not initialized");
  }
  return ctx;
}

Given("the DEN service domain follows choreography reference {string}", function (this: object, choreographyRef: string) {
  const refPath = path.resolve(process.cwd(), "..", choreographyRef);
  assert.ok(fs.existsSync(refPath), `Missing choreography reference: ${choreographyRef}`);
  const ports = createInMemorySourceDedupAuditPorts();
  const service = new EvNewsSourceDedupAuditTrailGuardService(ports.store, ports.outbox, {
    verifiedDomains: ["electrek.co", "insideevs.com", "cleantechnica.com"],
    allowHttp: false,
    now: () => new Date("2026-12-30T11:45:00.000Z"),
  });
  contexts.set(this, {
    ports,
    service,
    request: null,
    result: null,
    error: null,
    initialAdmittedCount: 0,
    verifiedArticleId: null,
  });
});

When("a valid domain request for {string} is processed", async function (this: object, cardId: string) {
  const ctx = getContext(this);
  ctx.request = {
    articleId: `${cardId.toLowerCase()}-article-1`,
    title: "800V Fast Charging Network Expands Across Corridor",
    sourceUrl: "https://electrek.co/2026/12/30/800v-corridor/?utm_source=feed&b=2&a=1#section",
    citations: [
      "https://insideevs.com/news/701234/800v-charging-specs/?utm_medium=social",
    ],
    actorRole: "ingestion-worker",
    correlationId: `${cardId}-corr-1`,
  };
  ctx.result = await ctx.service.evaluateAndAuditSubmission(ctx.request);
  await ctx.service.transitionArticleState({
    articleId: ctx.result.articleId,
    targetState: "PUBLISHED",
    actorRole: "owner",
    correlationId: `${cardId}-corr-2`,
    justification: "Owner approved verified EV news item for newsletter publication",
  });
});

Then("the operation completes atomically and records an auditable outcome", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.result);
  assert.equal(ctx.result.state, "VERIFIED");
  assert.equal(ctx.result.canonicalUrl, "https://electrek.co/2026/12/30/800v-corridor?a=1&b=2");
  assert.equal(ctx.result.verifiedCitationCount, 1);

  const admitted = await ctx.ports.store.listAdmittedArticles();
  assert.equal(admitted.length, 1);
  assert.equal(admitted[0].state, "PUBLISHED");

  const trail = await ctx.ports.store.listAuditEntries();
  assert.equal(trail.length, 2);
  assert.equal(trail[0].fromState, "INGESTED");
  assert.equal(trail[0].toState, "VERIFIED");
  assert.equal(trail[1].fromState, "VERIFIED");
  assert.equal(trail[1].toState, "PUBLISHED");
  assert.equal(trail[1].prevHash, trail[0].entryHash);

  const integrity = await ctx.service.verifyAuditChain();
  assert.equal(integrity.valid, true);
  assert.equal(integrity.checkedCount, 2);

  const eventTypes = ctx.ports.outboxEvents().map((e) => e.type);
  assert.ok(eventTypes.includes("den.news.source.audit_verified.v1"));
  assert.ok(eventTypes.includes("den.news.source.state_transitioned.v1"));
});

Given("a malformed or out-of-policy request for {string}", async function (this: object, cardId: string) {
  const ports = createInMemorySourceDedupAuditPorts();
  const service = new EvNewsSourceDedupAuditTrailGuardService(ports.store, ports.outbox, {
    verifiedDomains: ["electrek.co", "insideevs.com"],
    allowHttp: false,
    now: () => new Date("2026-12-30T11:45:00.000Z"),
  });
  await service.evaluateAndAuditSubmission({
    articleId: `${cardId.toLowerCase()}-seed-1`,
    title: "Existing Verified EV Story",
    sourceUrl: "https://electrek.co/2026/12/30/existing-story",
    citations: ["https://insideevs.com/news/existing-citation"],
    actorRole: "ingestion-worker",
    correlationId: `${cardId}-seed-corr`,
  });
  contexts.set(this, {
    ports,
    service,
    request: {
      articleId: `${cardId.toLowerCase()}-dup-1`,
      title: "Duplicate EV Story With Tracking Params",
      sourceUrl: "https://electrek.co/2026/12/30/existing-story/?utm_campaign=repost",
      citations: ["https://insideevs.com/news/existing-citation"],
      actorRole: "ingestion-worker",
      correlationId: `${cardId}-dup-corr`,
    },
    result: null,
    error: null,
    initialAdmittedCount: (await ports.store.listAdmittedArticles()).length,
    verifiedArticleId: null,
  });
});

When("the DEN domain validates the request", async function (this: object) {
  const ctx = getContext(this);
  try {
    ctx.result = await ctx.service.evaluateAndAuditSubmission(ctx.request!);
  } catch (err) {
    ctx.error = err;
  }
});

Then("it fails closed with an explicit error and zero state corruption", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.error instanceof SourceDedupAuditError, "Expected explicit SourceDedupAuditError");
  assert.equal(ctx.error.code, "DUPLICATE_SOURCE_URL");

  const admitted = await ctx.ports.store.listAdmittedArticles();
  assert.equal(admitted.length, ctx.initialAdmittedCount, "Zero duplicate articles may be admitted");

  const quarantined = await ctx.ports.store.listQuarantinedRecords();
  assert.equal(quarantined.length, 1);
  assert.equal(quarantined[0].reason, "DUPLICATE_SOURCE_URL");

  const integrity = await ctx.service.verifyAuditChain();
  assert.equal(integrity.valid, true);
  assert.equal(integrity.checkedCount, 2);
  assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.source.quarantined.v1"));
});

Given("a verified audited source submission for {string}", async function (this: object, cardId: string) {
  const ports = createInMemorySourceDedupAuditPorts();
  const service = new EvNewsSourceDedupAuditTrailGuardService(ports.store, ports.outbox, {
    verifiedDomains: ["electrek.co", "insideevs.com"],
    allowHttp: false,
    now: () => new Date("2026-12-30T11:45:00.000Z"),
  });
  const articleId = `${cardId.toLowerCase()}-published-1`;
  await service.evaluateAndAuditSubmission({
    articleId,
    title: "Published EV Battery Recycling Update",
    sourceUrl: "https://electrek.co/2026/12/30/battery-recycling",
    citations: ["https://insideevs.com/news/battery-recycling-data"],
    actorRole: "ingestion-worker",
    correlationId: `${cardId}-pub-1`,
  });
  await service.transitionArticleState({
    articleId,
    targetState: "PUBLISHED",
    actorRole: "owner",
    correlationId: `${cardId}-pub-2`,
    justification: "Owner approved for publication",
  });
  contexts.set(this, {
    ports,
    service,
    request: null,
    result: null,
    error: null,
    initialAdmittedCount: (await ports.store.listAdmittedArticles()).length,
    verifiedArticleId: articleId,
  });
});

When("an invalid audit state transition is attempted for {string}", async function (this: object, cardId: string) {
  const ctx = getContext(this);
  try {
    await ctx.service.transitionArticleState({
      articleId: ctx.verifiedArticleId!,
      targetState: "QUARANTINED",
      actorRole: "ingestion-worker",
      correlationId: `${cardId}-illegal-transition`,
      justification: "Attempt illegal reverse transition after publish",
    });
  } catch (err) {
    ctx.error = err;
  }
});

Then(
  "it fails closed with audit error {string} and preserves an intact hash-chained audit trail",
  async function (this: object, expectedCode: string) {
    const ctx = getContext(this);
    assert.ok(ctx.error instanceof SourceDedupAuditError, "Expected explicit SourceDedupAuditError");
    assert.equal(ctx.error.code, expectedCode);
    const admitted = await ctx.ports.store.listAdmittedArticles();
    assert.equal(admitted.length, ctx.initialAdmittedCount);
    assert.equal(admitted[0].state, "PUBLISHED", "Article state must remain unchanged on invalid transition");
    const integrity = await ctx.service.verifyAuditChain();
    assert.equal(integrity.valid, true);
    assert.equal(integrity.checkedCount, 2);
  },
);
