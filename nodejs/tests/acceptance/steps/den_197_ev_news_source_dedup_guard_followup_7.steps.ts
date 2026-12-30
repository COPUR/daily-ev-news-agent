import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  EvNewsSourceDedupConcurrencyGuardService,
  SourceDedupConcurrencyError,
  createInMemorySourceDedupConcurrencyPorts,
  type ConcurrentSourceSubmissionResult,
} from "../../../src/services/dedupEngine/sourceDedupConcurrencyGuard.js";

type Den197Ctx = {
  ports: ReturnType<typeof createInMemorySourceDedupConcurrencyPorts>;
  service: EvNewsSourceDedupConcurrencyGuardService;
  payload: unknown;
  racingPayloads: unknown[];
  batches: [unknown[], unknown[]];
  result: ConcurrentSourceSubmissionResult | null;
  settledResults: PromiseSettledResult<ConcurrentSourceSubmissionResult>[];
  batchSettledResults: PromiseSettledResult<ConcurrentSourceSubmissionResult[]>[];
  error: unknown;
  initialAdmittedCount: number;
};

const contexts = new WeakMap<object, Den197Ctx>();

function getContext(world: object): Den197Ctx {
  const ctx = contexts.get(world);
  if (!ctx) {
    throw new Error("DEN-197 scenario context was not initialized");
  }
  return ctx;
}

function createServiceContext(options?: {
  simulatedWriteDelayMs?: number;
  maxInFlight?: number;
  lockTimeoutMs?: number;
}): Den197Ctx {
  const ports = createInMemorySourceDedupConcurrencyPorts({
    simulatedWriteDelayMs: options?.simulatedWriteDelayMs ?? 10,
  });
  const service = new EvNewsSourceDedupConcurrencyGuardService(ports.store, ports.outbox, {
    verifiedDomains: ["electrek.co", "insideevs.com", "cleantechnica.com"],
    allowHttp: false,
    maxInFlight: options?.maxInFlight ?? 16,
    lockTimeoutMs: options?.lockTimeoutMs ?? 500,
    now: () => new Date("2026-12-30T18:00:00.000Z"),
  });
  return {
    ports,
    service,
    payload: null,
    racingPayloads: [],
    batches: [[], []],
    result: null,
    settledResults: [],
    batchSettledResults: [],
    error: null,
    initialAdmittedCount: 0,
  };
}

Given(
  "the DEN concurrency dedup guard follows choreography reference {string}",
  function (this: object, choreographyRef: string) {
    const refPath = path.resolve(process.cwd(), "..", choreographyRef);
    assert.ok(fs.existsSync(refPath), `Missing choreography reference: ${choreographyRef}`);
    contexts.set(this, createServiceContext());
  },
);

When(
  "a valid concurrent domain request for {string} is processed",
  async function (this: object, cardId: string) {
    const ctx = getContext(this);
    ctx.payload = {
      articleId: `${cardId.toLowerCase()}-art-1`,
      idempotencyKey: `${cardId.toLowerCase()}-idem-1`,
      title: "Solid-State EV Battery Pilot Line Reaches 500 Wh/kg Milestone",
      sourceUrl: "https://electrek.co/2026/12/30/solid-state-pilot/?utm_source=rss&b=2&a=1#lead",
      citations: [
        "https://insideevs.com/news/solid-state-pilot-data/?utm_medium=social",
      ],
      actorRole: "ingestion-worker",
    };
    ctx.result = await ctx.service.admitSubmission(ctx.payload);
  },
);

Then(
  "the concurrency guard admits the source atomically and records an auditable outcome",
  async function (this: object) {
    const ctx = getContext(this);
    assert.ok(ctx.result);
    assert.equal(ctx.result.canonicalUrl, "https://electrek.co/2026/12/30/solid-state-pilot?a=1&b=2");
    assert.equal(ctx.result.verifiedCitationCount, 1);
    assert.equal(ctx.result.concurrencyVersion, 1);
    assert.equal(ctx.result.idempotentReplay, false);
    assert.match(ctx.result.canonicalFingerprint, /^[a-f0-9]{64}$/);

    const admitted = await ctx.ports.store.listAdmittedSources();
    assert.equal(admitted.length, 1);
    const audits = await ctx.ports.store.listAuditRecords();
    assert.equal(audits.length, 1);
    assert.equal(audits[0].outcome, "ACCEPTED");
    assert.equal(audits[0].concurrencyVersion, 1);
    assert.ok(
      ctx.ports.outboxEvents().some((e) => e.type === "den.news.source.concurrency_admitted.v1"),
    );
  },
);

Given(
  "a duplicate or unverified citation request for {string}",
  async function (this: object, cardId: string) {
    const ctx = createServiceContext();
    await ctx.service.admitSubmission({
      articleId: `${cardId.toLowerCase()}-seed-1`,
      idempotencyKey: `${cardId.toLowerCase()}-seed-idem`,
      title: "Seeded EV Charging Corridor Expansion",
      sourceUrl: "https://electrek.co/2026/12/30/corridor-expansion",
      citations: ["https://insideevs.com/news/corridor-expansion-spec"],
      actorRole: "ingestion-worker",
    });
    ctx.initialAdmittedCount = (await ctx.ports.store.listAdmittedSources()).length;
    ctx.payload = {
      articleId: `${cardId.toLowerCase()}-unverified-1`,
      idempotencyKey: `${cardId.toLowerCase()}-unverified-idem`,
      title: "Unverified Citation Claim On EV Range",
      sourceUrl: "https://electrek.co/2026/12/30/range-claim",
      citations: ["https://unverified-rumor-blog.example/ev-range"],
      actorRole: "ingestion-worker",
    };
    contexts.set(this, ctx);
  },
);

When(
  "the DEN concurrency dedup guard validates the request",
  async function (this: object) {
    const ctx = getContext(this);
    try {
      ctx.result = await ctx.service.admitSubmission(ctx.payload);
    } catch (err) {
      ctx.error = err;
    }
  },
);

Then(
  "it fails closed with concurrency guard error {string} and zero state corruption",
  async function (this: object, expectedCode: string) {
    const ctx = getContext(this);
    assert.ok(ctx.error instanceof SourceDedupConcurrencyError);
    assert.equal(ctx.error.code, expectedCode);

    const admitted = await ctx.ports.store.listAdmittedSources();
    assert.equal(admitted.length, ctx.initialAdmittedCount);

    const quarantined = await ctx.ports.store.listQuarantinedRecords();
    assert.equal(quarantined.length, 1);
    assert.equal(quarantined[0].reason, expectedCode);

    assert.ok(
      ctx.ports.outboxEvents().some((e) => e.type === "den.news.source.quarantined.v1"),
    );
  },
);

Given(
  "{int} concurrent worker submissions racing on the same canonical EV news URL for {string}",
  function (this: object, workerCount: number, cardId: string) {
    const ctx = createServiceContext({ simulatedWriteDelayMs: 15, maxInFlight: workerCount + 4 });
    const trackingVariants = [
      "https://electrek.co/2026/12/30/ev-grid-v2g/?utm_source=rss&a=1&b=2",
      "https://electrek.co/2026/12/30/ev-grid-v2g?b=2&a=1&fbclid=abc123#top",
      "https://ELECTREK.CO/2026/12/30/ev-grid-v2g/?gclid=xyz&a=1&b=2",
      "https://electrek.co/2026/12/30/ev-grid-v2g?ref=home&a=1&b=2",
      "https://electrek.co/2026/12/30/ev-grid-v2g/?mc_cid=99&b=2&a=1",
      "https://electrek.co/2026/12/30/ev-grid-v2g?a=1&b=2&utm_campaign=push",
    ];
    ctx.racingPayloads = Array.from({ length: workerCount }, (_, index) => ({
      articleId: `${cardId.toLowerCase()}-race-${index + 1}`,
      idempotencyKey: `${cardId.toLowerCase()}-race-idem-${index + 1}`,
      title: `V2G EV Fleet Trial Report Variant ${index + 1}`,
      sourceUrl: trackingVariants[index % trackingVariants.length],
      citations: ["https://insideevs.com/news/v2g-fleet-trial-data"],
      actorRole: `ingestion-worker-${index + 1}`,
    }));
    contexts.set(this, ctx);
  },
);

When(
  "all racing submissions are evaluated simultaneously by the DEN concurrency dedup guard",
  async function (this: object) {
    const ctx = getContext(this);
    ctx.settledResults = await Promise.allSettled(
      ctx.racingPayloads.map((payload) => ctx.service.admitSubmission(payload)),
    );
  },
);

Then(
  "exactly {int} submission is admitted and {int} racers are quarantined with zero state corruption",
  async function (this: object, expectedAdmitted: number, expectedQuarantined: number) {
    const ctx = getContext(this);
    const fulfilled = ctx.settledResults.filter((r) => r.status === "fulfilled");
    const rejected = ctx.settledResults.filter((r) => r.status === "rejected");

    assert.equal(fulfilled.length, expectedAdmitted);
    assert.equal(rejected.length, expectedQuarantined);

    for (const rej of rejected) {
      assert.ok(rej.reason instanceof SourceDedupConcurrencyError);
      assert.ok(
        rej.reason.code === "CONCURRENT_DUPLICATE_SOURCE_URL" ||
          rej.reason.code === "DUPLICATE_SOURCE_URL",
      );
    }

    const admitted = await ctx.ports.store.listAdmittedSources();
    assert.equal(admitted.length, expectedAdmitted);
    const quarantined = await ctx.ports.store.listQuarantinedRecords();
    assert.equal(quarantined.length, expectedQuarantined);
    assert.equal(ctx.ports.store.getVersion(), expectedAdmitted);
  },
);

Given(
  "two overlapping batches in opposite canonical URL order for {string}",
  function (this: object, cardId: string) {
    const ctx = createServiceContext({ simulatedWriteDelayMs: 12, maxInFlight: 8, lockTimeoutMs: 1000 });
    const batchA = [
      {
        articleId: `${cardId.toLowerCase()}-batchA-1`,
        idempotencyKey: `${cardId.toLowerCase()}-batchA-idem-1`,
        title: "EV Battery Recycling Facility Phase 1",
        sourceUrl: "https://electrek.co/2026/12/30/battery-recycling-alpha",
        citations: ["https://insideevs.com/news/battery-recycling-alpha"],
        actorRole: "batch-worker-a",
      },
      {
        articleId: `${cardId.toLowerCase()}-batchA-2`,
        idempotencyKey: `${cardId.toLowerCase()}-batchA-idem-2`,
        title: "EV Battery Recycling Facility Phase 2",
        sourceUrl: "https://cleantechnica.com/2026/12/30/battery-recycling-beta",
        citations: ["https://insideevs.com/news/battery-recycling-beta"],
        actorRole: "batch-worker-a",
      },
    ];
    const batchB = [
      {
        articleId: `${cardId.toLowerCase()}-batchB-1`,
        idempotencyKey: `${cardId.toLowerCase()}-batchB-idem-1`,
        title: "EV Battery Recycling Facility Phase 2 Mirror",
        sourceUrl: "https://cleantechnica.com/2026/12/30/battery-recycling-beta/?utm_source=mirror",
        citations: ["https://insideevs.com/news/battery-recycling-beta"],
        actorRole: "batch-worker-b",
      },
      {
        articleId: `${cardId.toLowerCase()}-batchB-2`,
        idempotencyKey: `${cardId.toLowerCase()}-batchB-idem-2`,
        title: "EV Battery Recycling Facility Phase 1 Mirror",
        sourceUrl: "https://electrek.co/2026/12/30/battery-recycling-alpha/?fbclid=mirror",
        citations: ["https://insideevs.com/news/battery-recycling-alpha"],
        actorRole: "batch-worker-b",
      },
    ];
    ctx.batches = [batchA, batchB];
    contexts.set(this, ctx);
  },
);

When(
  "both batches are processed concurrently by the DEN concurrency dedup guard",
  async function (this: object) {
    const ctx = getContext(this);
    ctx.batchSettledResults = await Promise.allSettled([
      ctx.service.admitBatchAtomically(ctx.batches[0]),
      ctx.service.admitBatchAtomically(ctx.batches[1]),
    ]);
  },
);

Then(
  "lock ordering completes without deadlock and exactly one batch commits atomically while the conflicting batch fails closed",
  async function (this: object) {
    const ctx = getContext(this);
    const fulfilled = ctx.batchSettledResults.filter((r) => r.status === "fulfilled");
    const rejected = ctx.batchSettledResults.filter((r) => r.status === "rejected");

    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0].reason instanceof SourceDedupConcurrencyError);
    assert.ok(
      rejected[0].reason.code === "CONCURRENT_DUPLICATE_SOURCE_URL" ||
        rejected[0].reason.code === "DUPLICATE_SOURCE_URL",
    );

    const admitted = await ctx.ports.store.listAdmittedSources();
    assert.equal(admitted.length, 2);
    const admittedRoles = new Set(admitted.map((item) => item.actorRole));
    assert.equal(admittedRoles.size, 1);
  },
);
