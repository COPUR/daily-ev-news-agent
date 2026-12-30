import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  EvNewsFeedFreshnessSlaInputValidationGuardService,
  FeedFreshnessSlaInputValidationError,
  createInMemoryFreshnessSlaInputValidationPorts,
  type ValidatedFreshDigestResult,
} from "../../../src/services/freshnessSlaInputValidationGuard.js";

type Den194Ctx = {
  ports: ReturnType<typeof createInMemoryFreshnessSlaInputValidationPorts>;
  service: EvNewsFeedFreshnessSlaInputValidationGuardService;
  payload: unknown;
  result: ValidatedFreshDigestResult | null;
  error: unknown;
  initialSelectedCount: number;
};

const contexts = new WeakMap<object, Den194Ctx>();

function getContext(world: object): Den194Ctx {
  const ctx = contexts.get(world);
  if (!ctx) {
    throw new Error("DEN-194 scenario context was not initialized");
  }
  return ctx;
}

Given("the DEN service domain follows choreography reference {string}", function (this: object, choreographyRef: string) {
  const refPath = path.resolve(process.cwd(), "..", choreographyRef);
  assert.ok(fs.existsSync(refPath), `Missing choreography reference: ${choreographyRef}`);
  const ports = createInMemoryFreshnessSlaInputValidationPorts();
  const service = new EvNewsFeedFreshnessSlaInputValidationGuardService(ports.store, ports.outbox, {
    freshnessWindowHours: 24,
    maxFutureSkewMinutes: 15,
    now: () => new Date("2026-12-30T15:05:00.000Z"),
  });
  contexts.set(this, {
    ports,
    service,
    payload: null,
    result: null,
    error: null,
    initialSelectedCount: 0,
  });
});

When("a valid domain request for {string} is processed", async function (this: object, cardId: string) {
  const ctx = getContext(this);
  ctx.payload = {
    digestId: `${cardId.toLowerCase()}-digest-1`,
    actorRole: "ingestion-worker",
    articles: [
      {
        articleId: "fresh-ev-1",
        title: "Megawatt EV Charging Corridor Commissioned",
        sourceUrl: "https://electrek.co/2026/12/30/megawatt-corridor",
        publishedAt: "2026-12-30T11:00:00.000Z",
      },
      {
        articleId: "fresh-ev-2",
        title: "Solid-State Battery Factory Enters Pilot Production",
        sourceUrl: "https://insideevs.com/news/solid-state-pilot",
        publishedAt: "2026-12-30T14:00:00.000Z",
      },
    ],
  };
  ctx.result = await ctx.service.validateAndSelectFreshDigest(ctx.payload);
});

Then("the operation completes atomically and records an auditable outcome", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(ctx.result);
  assert.equal(ctx.result.selectedCount, 2);
  assert.deepEqual(ctx.result.selectedArticleIds, ["fresh-ev-1", "fresh-ev-2"]);
  assert.match(ctx.result.digestFingerprint, /^[a-f0-9]{64}$/);

  const selected = await ctx.ports.store.listSelectedArticles();
  assert.equal(selected.length, 2);
  const audits = await ctx.ports.store.listAuditRecords();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].outcome, "ACCEPTED");
  assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.freshness_sla.input_validated.v1"));
});

Given("a malformed or out-of-policy request for {string}", async function (this: object, cardId: string) {
  const ports = createInMemoryFreshnessSlaInputValidationPorts();
  const service = new EvNewsFeedFreshnessSlaInputValidationGuardService(ports.store, ports.outbox, {
    freshnessWindowHours: 24,
    maxFutureSkewMinutes: 15,
    now: () => new Date("2026-12-30T15:05:00.000Z"),
  });
  contexts.set(this, {
    ports,
    service,
    payload: {
      digestId: `${cardId.toLowerCase()}-stale-digest`,
      actorRole: "ingestion-worker",
      articles: [
        {
          articleId: "fresh-ok-1",
          title: "Fresh EV Article",
          sourceUrl: "https://electrek.co/2026/12/30/fresh",
          publishedAt: "2026-12-30T13:00:00.000Z",
        },
        {
          articleId: "stale-old-1",
          title: "Stale EV Article From Last Week",
          sourceUrl: "https://electrek.co/2026/12/20/stale",
          publishedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
    },
    result: null,
    error: null,
    initialSelectedCount: (await ports.store.listSelectedArticles()).length,
  });
});

Given(
  "an untrusted malformed digest payload for {string} with injected script markup",
  async function (this: object, cardId: string) {
    const ports = createInMemoryFreshnessSlaInputValidationPorts();
    const service = new EvNewsFeedFreshnessSlaInputValidationGuardService(ports.store, ports.outbox, {
      freshnessWindowHours: 24,
      maxFutureSkewMinutes: 15,
      now: () => new Date("2026-12-30T15:05:00.000Z"),
    });
    contexts.set(this, {
      ports,
      service,
      payload: {
        digestId: `${cardId.toLowerCase()}-xss-digest`,
        actorRole: "ingestion-worker",
        articles: [
          {
            articleId: "xss-article-1",
            title: "Breaking EV <script>alert(1)</script> News",
            sourceUrl: "https://electrek.co/2026/12/30/xss",
            publishedAt: "2026-12-30T14:30:00.000Z",
          },
        ],
      },
      result: null,
      error: null,
      initialSelectedCount: (await ports.store.listSelectedArticles()).length,
    });
  },
);

When("the DEN domain validates the request", async function (this: object) {
  const ctx = getContext(this);
  try {
    ctx.result = await ctx.service.validateAndSelectFreshDigest(ctx.payload);
  } catch (err) {
    ctx.error = err;
  }
});

Then("it fails closed with an explicit error and zero state corruption", async function (this: object) {
  const ctx = getContext(this);
  assert.ok(
    ctx.error instanceof FeedFreshnessSlaInputValidationError,
    "Expected explicit FeedFreshnessSlaInputValidationError",
  );
  assert.equal(ctx.error.code, "STALE_ARTICLE");
  const selected = await ctx.ports.store.listSelectedArticles();
  assert.equal(selected.length, ctx.initialSelectedCount, "Zero partial articles may be selected on failure");
  const telemetry = await ctx.ports.store.listSuppressionTelemetry();
  assert.equal(telemetry.length, 1);
  assert.equal(telemetry[0].reason, "STALE_ARTICLE");
  assert.equal(telemetry[0].articleId, "stale-old-1");
  assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.article.stale_suppressed.v1"));
});

Then(
  "it fails closed with freshness validation error {string} and zero state corruption",
  async function (this: object, expectedCode: string) {
    const ctx = getContext(this);
    assert.ok(
      ctx.error instanceof FeedFreshnessSlaInputValidationError,
      "Expected explicit FeedFreshnessSlaInputValidationError",
    );
    assert.equal(ctx.error.code, expectedCode);
    const selected = await ctx.ports.store.listSelectedArticles();
    assert.equal(selected.length, ctx.initialSelectedCount, "Zero partial selection on malformed input");
    const telemetry = await ctx.ports.store.listSuppressionTelemetry();
    assert.equal(telemetry.length, 1);
    assert.equal(telemetry[0].reason, expectedCode);
    assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.article.stale_suppressed.v1"));
  },
);
