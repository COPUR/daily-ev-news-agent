import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  EvNewsSourceDedupInputValidationGuardService,
  SourceDedupInputValidationError,
  createInMemorySourceDedupInputValidationPorts,
  type ValidatedSourceSubmissionResult,
} from "../../../src/services/dedupEngine/sourceDedupInputValidationGuard.js";

type Den191Ctx = {
  ports: ReturnType<typeof createInMemorySourceDedupInputValidationPorts>;
  service: EvNewsSourceDedupInputValidationGuardService;
  payload: unknown;
  result: ValidatedSourceSubmissionResult | null;
  error: unknown;
  initialAdmittedCount: number;
};

const contexts = new WeakMap<object, Den191Ctx>();

function getContext(world: object): Den191Ctx {
  const ctx = contexts.get(world);
  if (!ctx) {
    throw new Error("DEN-191 scenario context was not initialized");
  }
  return ctx;
}

Given("the DEN service domain follows choreography reference {string}", function (this: object, choreographyRef: string) {
  const refPath = path.resolve(process.cwd(), "..", choreographyRef);
  assert.ok(fs.existsSync(refPath), `Missing choreography reference: ${choreographyRef}`);
  const ports = createInMemorySourceDedupInputValidationPorts();
  const service = new EvNewsSourceDedupInputValidationGuardService(ports.store, ports.outbox, {
    verifiedDomains: ["electrek.co", "insideevs.com", "cleantechnica.com"],
    allowHttp: false,
    now: () => new Date("2026-12-30T14:05:00.000Z"),
  });
  contexts.set(this, {
    ports,
    service,
    payload: null,
    result: null,
    error: null,
    initialAdmittedCount: 0,
  });
});

When("a valid domain request for {string} is processed", async function (this: object, cardId: string) {
  const ctx = getContext(this);
  ctx.payload = {
    articleId: `${cardId.toLowerCase()}-art-1`,
    title: "800V Megawatt Charging Hub Opens Along Highway Corridor",
    sourceUrl: "https://electrek.co/2026/12/30/megawatt-hub/?utm_source=rss&b=2&a=1#main",
    citations: [
      "https://insideevs.com/news/megawatt-hub-specs/?utm_medium=social",
    ],
    actorRole: "ingestion-worker",
  };
  ctx.result = await ctx.service.validateAndAdmitSubmission(ctx.payload);
});

Then("the operation completes atomically and records an auditable outcome", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.result);
  assert.equal(ctx.result.canonicalUrl, "https://electrek.co/2026/12/30/megawatt-hub?a=1&b=2");
  assert.equal(ctx.result.verifiedCitationCount, 1);
  assert.match(ctx.result.canonicalFingerprint, /^[a-f0-9]{64}$/);

  const admitted = await ctx.ports.store.listAdmittedSources();
  assert.equal(admitted.length, 1);
  const audits = await ctx.ports.store.listAuditRecords();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].outcome, "ACCEPTED");
  assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.source.input_validated.v1"));
});

Given("a malformed or out-of-policy request for {string}", async function (this: object, cardId: string) {
  const ports = createInMemorySourceDedupInputValidationPorts();
  const service = new EvNewsSourceDedupInputValidationGuardService(ports.store, ports.outbox, {
    verifiedDomains: ["electrek.co", "insideevs.com"],
    allowHttp: false,
    now: () => new Date("2026-12-30T14:05:00.000Z"),
  });
  await service.validateAndAdmitSubmission({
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
      articleId: `${cardId.toLowerCase()}-dup-1`,
      title: "Duplicate Seeded Story With Tracking Query",
      sourceUrl: "https://electrek.co/2026/12/30/seeded-story/?utm_campaign=repost",
      citations: ["https://insideevs.com/news/seeded-ref"],
      actorRole: "ingestion-worker",
    },
    result: null,
    error: null,
    initialAdmittedCount: (await ports.store.listAdmittedSources()).length,
  });
});

Given(
  "an untrusted malformed payload for {string} with injected script markup",
  async function (this: object, cardId: string) {
    const ports = createInMemorySourceDedupInputValidationPorts();
    const service = new EvNewsSourceDedupInputValidationGuardService(ports.store, ports.outbox, {
      verifiedDomains: ["electrek.co", "insideevs.com"],
      allowHttp: false,
      now: () => new Date("2026-12-30T14:05:00.000Z"),
    });
    contexts.set(this, {
      ports,
      service,
      payload: {
        articleId: `${cardId.toLowerCase()}-xss-1`,
        title: "EV News <script>alert(1)</script> Breaking",
        sourceUrl: "https://electrek.co/2026/12/30/xss-test",
        citations: ["https://insideevs.com/news/ref-1"],
        actorRole: "ingestion-worker",
      },
      result: null,
      error: null,
      initialAdmittedCount: (await ports.store.listAdmittedSources()).length,
    });
  },
);

When("the DEN domain validates the request", async function (this: object) {
  const ctx = getContext(this);
  try {
    ctx.result = await ctx.service.validateAndAdmitSubmission(ctx.payload);
  } catch (err) {
    ctx.error = err;
  }
});

Then("it fails closed with an explicit error and zero state corruption", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.error instanceof SourceDedupInputValidationError, "Expected explicit SourceDedupInputValidationError");
  assert.equal(ctx.error.code, "DUPLICATE_SOURCE_URL");
  const admitted = await ctx.ports.store.listAdmittedSources();
  assert.equal(admitted.length, ctx.initialAdmittedCount, "Zero duplicate sources may be admitted");
  const quarantined = await ctx.ports.store.listQuarantinedRecords();
  assert.equal(quarantined.length, 1);
  assert.equal(quarantined[0].reason, "DUPLICATE_SOURCE_URL");
  assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.source.quarantined.v1"));
});

Then(
  "it fails closed with validation error {string} and zero state corruption",
  async function (this: object, expectedCode: string) {
    const ctx = getContext(this);
    assert.ok(ctx.error instanceof SourceDedupInputValidationError, "Expected explicit SourceDedupInputValidationError");
    assert.equal(ctx.error.code, expectedCode);
    const admitted = await ctx.ports.store.listAdmittedSources();
    assert.equal(admitted.length, ctx.initialAdmittedCount, "Zero partial admission on validation failure");
    const quarantined = await ctx.ports.store.listQuarantinedRecords();
    assert.equal(quarantined.length, 1);
    assert.equal(quarantined[0].reason, expectedCode);
    assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.source.quarantined.v1"));
  },
);
