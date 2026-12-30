import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  EvNewsSourceDedupRecoveryGuardService,
  SourceDedupRecoveryError,
  TransientDownstreamError,
  createInMemorySourceDedupRecoveryPorts,
  type SourceDedupRecoveryResult,
} from "../../../src/services/dedupEngine/sourceDedupRecoveryGuard.js";

type Den199Ctx = {
  ports: ReturnType<typeof createInMemorySourceDedupRecoveryPorts>;
  service: EvNewsSourceDedupRecoveryGuardService;
  payload: unknown;
  result: SourceDedupRecoveryResult | null;
  error: unknown;
  initialAdmittedCount: number;
  nowMs: number;
  backoffDelaysMs: number[];
};

const contexts = new WeakMap<object, Den199Ctx>();

function getContext(world: object): Den199Ctx {
  const ctx = contexts.get(world);
  if (!ctx) {
    throw new Error("DEN-199 scenario context was not initialized");
  }
  return ctx;
}

function buildValidPayload(cardId: string, suffix = "1") {
  return {
    idempotencyKey: `${cardId.toLowerCase()}-req-${suffix}`,
    articleId: `${cardId.toLowerCase()}-art-${suffix}`,
    title: "800V Megawatt Charging Corridor Expands Across Intercity Hubs",
    sourceUrl: `https://electrek.co/2026/12/30/megawatt-corridor-${suffix}/?utm_source=rss&b=2&a=1#section`,
    citations: [
      `https://insideevs.com/news/megawatt-corridor-${suffix}/?utm_medium=social`,
    ],
    actorRole: "ingestion-worker",
  };
}

Given("the DEN service domain follows choreography reference {string}", function (this: object, choreographyRef: string) {
  const refPath = path.resolve(process.cwd(), "..", choreographyRef);
  assert.ok(fs.existsSync(refPath), `Missing choreography reference: ${choreographyRef}`);

  const ports = createInMemorySourceDedupRecoveryPorts();
  const backoffDelaysMs: number[] = [];
  let nowMs = Date.parse("2026-12-30T18:00:00.000Z");

  const service = new EvNewsSourceDedupRecoveryGuardService(ports.store, ports.outbox, {
    verifiedDomains: ["electrek.co", "insideevs.com", "cleantechnica.com"],
    allowHttp: false,
    maxRetryAttempts: 2,
    baseBackoffMs: 25,
    maxBackoffMs: 200,
    circuitFailureThreshold: 1,
    circuitCooldownMs: 5_000,
    now: () => new Date(nowMs),
    sleep: async (ms: number) => {
      backoffDelaysMs.push(ms);
      nowMs += ms;
    },
  });

  contexts.set(this, {
    ports,
    service,
    payload: null,
    result: null,
    error: null,
    initialAdmittedCount: 0,
    nowMs,
    backoffDelaysMs,
  });
});

Given("the downstream store and outbox fail transiently before recovering for {string}", function (this: object, cardId: string) {
  const ctx = getContext(this);
  assert.ok(cardId.length > 0);
  ctx.ports.injectTransientStoreCommitFailures(1, "ECONNRESET: replica set election in progress");
  ctx.ports.injectTransientOutboxFailures(1, "OUTBOX_UNAVAILABLE: broker lease refresh");
});

Given("the downstream outbox remains unavailable beyond the retry budget for {string}", function (this: object, cardId: string) {
  const ctx = getContext(this);
  ctx.payload = buildValidPayload(cardId, "exhausted");
  ctx.ports.injectTransientOutboxFailures(10, "OUTBOX_UNAVAILABLE: persistent partition outage");
});

When("a valid domain request for {string} is processed", async function (this: object, cardId: string) {
  const ctx = getContext(this);
  ctx.payload = buildValidPayload(cardId, "happy");
  ctx.result = await ctx.service.processSubmissionWithRecovery(ctx.payload);
});

Then("the operation completes atomically and records an auditable outcome", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.result);
  assert.equal(ctx.result.status, "ADMITTED");
  assert.equal(ctx.result.canonicalUrl, "https://electrek.co/2026/12/30/megawatt-corridor-happy?a=1&b=2");
  assert.equal(ctx.result.verifiedCitationCount, 1);
  assert.match(ctx.result.canonicalFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(ctx.result.idempotentReplay, false);

  const admitted = await ctx.ports.store.listAdmittedSources();
  assert.equal(admitted.length, 1);
  const audits = await ctx.ports.store.listAuditRecords();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].outcome, "ACCEPTED");
  assert.ok(ctx.ports.outboxEvents().some((event) => event.type === "den.news.source.dedup_recovered.v1"));
});

Then("the operation recovers atomically within the retry budget and records recovery telemetry", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.result);
  assert.equal(ctx.result.status, "ADMITTED");
  assert.equal(ctx.result.recoveryAttempts, 2);
  assert.deepEqual(ctx.backoffDelaysMs, [25, 25]);

  const admitted = await ctx.ports.store.listAdmittedSources();
  assert.equal(admitted.length, 1);
  assert.equal(ctx.ports.outboxEvents().length, 1);
  assert.equal(ctx.ports.outboxEvents()[0].type, "den.news.source.dedup_recovered.v1");

  const replay = await ctx.service.processSubmissionWithRecovery(ctx.payload);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.canonicalFingerprint, ctx.result.canonicalFingerprint);
  assert.equal((await ctx.ports.store.listAdmittedSources()).length, 1);
  assert.equal(ctx.ports.outboxEvents().length, 1);
});

Given("a malformed or out-of-policy request for {string}", async function (this: object, cardId: string) {
  const ports = createInMemorySourceDedupRecoveryPorts();
  const nowMs = Date.parse("2026-12-30T18:00:00.000Z");
  const service = new EvNewsSourceDedupRecoveryGuardService(ports.store, ports.outbox, {
    verifiedDomains: ["electrek.co", "insideevs.com"],
    allowHttp: false,
    now: () => new Date(nowMs),
    sleep: async () => undefined,
  });

  await service.processSubmissionWithRecovery({
    idempotencyKey: `${cardId.toLowerCase()}-seed-1`,
    articleId: `${cardId.toLowerCase()}-seed-1`,
    title: "Seeded Valid EV News Item",
    sourceUrl: "https://electrek.co/2026/12/30/seeded-story",
    citations: ["https://insideevs.com/news/seeded-ref"],
    actorRole: "ingestion-worker",
  });

  contexts.set(this, {
    ports,
    service,
    payload: {
      idempotencyKey: `${cardId.toLowerCase()}-dup-1`,
      articleId: `${cardId.toLowerCase()}-dup-1`,
      title: "Duplicate Seeded Story With Tracking Query",
      sourceUrl: "https://electrek.co/2026/12/30/seeded-story/?utm_campaign=repost",
      citations: ["https://insideevs.com/news/seeded-ref"],
      actorRole: "ingestion-worker",
    },
    result: null,
    error: null,
    initialAdmittedCount: 1,
    nowMs,
    backoffDelaysMs: [],
  });
});

When("the DEN domain validates the request", async function (this: object) {
  const ctx = getContext(this);
  try {
    ctx.result = await ctx.service.processSubmissionWithRecovery(ctx.payload);
  } catch (err) {
    ctx.error = err;
  }
});

Then("it fails closed with an explicit error and zero state corruption", async function (this: object) {
  const ctx = getContext(this);
  assert.equal(ctx.result, null);
  assert.ok(ctx.error instanceof SourceDedupRecoveryError);
  assert.equal(ctx.error.code, "DUPLICATE_SOURCE_URL");

  const admitted = await ctx.ports.store.listAdmittedSources();
  assert.equal(admitted.length, ctx.initialAdmittedCount);
  const quarantined = await ctx.ports.store.listQuarantinedSources();
  assert.equal(quarantined.length, 1);
  assert.equal(quarantined[0].reasonCode, "DUPLICATE_SOURCE_URL");
  assert.ok(ctx.ports.outboxEvents().some((event) => event.type === "den.news.source.quarantined.v1"));
});

Then("it fails closed with recovery error {string} and zero state corruption", async function (this: object, expectedCode: string) {
  const ctx = getContext(this);
  assert.equal(ctx.result, null);
  assert.ok(ctx.error instanceof SourceDedupRecoveryError);
  assert.equal(ctx.error.code, expectedCode);
  assert.ok(ctx.error.cause instanceof TransientDownstreamError);

  const admitted = await ctx.ports.store.listAdmittedSources();
  assert.equal(admitted.length, 0, "Staged admission must be rolled back on exhausted outbox recovery");
  assert.equal(ctx.ports.outboxEvents().length, 0);

  const audits = await ctx.ports.store.listAuditRecords();
  assert.ok(audits.some((record) => record.outcome === "RECOVERY_FAILED"));
});

Then("a subsequent request fails fast with circuit error {string} until cooldown elapses", async function (this: object, expectedCode: string) {
  const ctx = getContext(this);
  let circuitError: unknown = null;
  try {
    await ctx.service.processSubmissionWithRecovery(buildValidPayload("DEN-199", "while-open"));
  } catch (err) {
    circuitError = err;
  }
  assert.ok(circuitError instanceof SourceDedupRecoveryError);
  assert.equal(circuitError.code, expectedCode);
  assert.equal(ctx.service.getCircuitState().state, "OPEN");
});
