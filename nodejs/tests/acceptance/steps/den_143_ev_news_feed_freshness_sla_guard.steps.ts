import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  EvNewsFeedFreshnessSlaGuardService,
  FeedFreshnessSlaError,
  createInMemoryFreshnessSlaPorts,
  type FreshDigestRequest,
  type FreshDigestResult,
} from "../../../src/services/freshnessSlaGuard.js";

type Den143Ctx = {
  ports: ReturnType<typeof createInMemoryFreshnessSlaPorts>;
  service: EvNewsFeedFreshnessSlaGuardService;
  request: FreshDigestRequest | null;
  result: FreshDigestResult | null;
  error: unknown;
  initialSelectedCount: number;
};

let ctx: Den143Ctx;

Given("the DEN service domain follows choreography reference {string}", (choreographyRef: string) => {
  const refPath = path.resolve(process.cwd(), "..", choreographyRef);
  assert.ok(fs.existsSync(refPath), `Missing choreography reference: ${choreographyRef}`);
  const ports = createInMemoryFreshnessSlaPorts();
  const service = new EvNewsFeedFreshnessSlaGuardService(ports.store, ports.outbox, {
    freshnessWindowHours: 24,
    now: () => new Date("2026-12-30T00:00:00.000Z"),
  });
  ctx = {
    ports,
    service,
    request: null,
    result: null,
    error: null,
    initialSelectedCount: 0,
  };
});

When("a valid domain request for {string} is processed", async (cardId: string) => {
  ctx.request = {
    digestId: `${cardId}-digest-1`,
    articles: [
      {
        articleId: "fresh-1",
        title: "Megawatt EV Charging Station Opens",
        sourceUrl: "https://electrek.co/2026/12/29/megawatt-charging",
        publishedAt: "2026-12-29T20:00:00.000Z",
      },
      {
        articleId: "fresh-2",
        title: "Solid-State Cell Energy Density Milestone",
        sourceUrl: "https://insideevs.com/news/solid-state-density",
        publishedAt: "2026-12-29T22:30:00.000Z",
      },
    ],
  };
  ctx.result = await ctx.service.validateAndSelectFreshDigest(ctx.request);
});

Then("the operation completes atomically and records an auditable outcome", async () => {
  assert.ok(ctx.result);
  assert.equal(ctx.result.selectedCount, 2);
  const selected = await ctx.ports.store.listSelectedArticles();
  assert.equal(selected.length, 2);
  const audits = await ctx.ports.store.listAuditRecords();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].outcome, "SELECTED");
  assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.freshness_sla.verified.v1"));
});

Given("a malformed or out-of-policy request for {string}", async (cardId: string) => {
  const ports = createInMemoryFreshnessSlaPorts();
  const service = new EvNewsFeedFreshnessSlaGuardService(ports.store, ports.outbox, {
    freshnessWindowHours: 24,
    now: () => new Date("2026-12-30T00:00:00.000Z"),
  });
  ctx = {
    ports,
    service,
    request: {
      digestId: `${cardId}-stale-digest-1`,
      articles: [
        {
          articleId: "fresh-ok",
          title: "Fresh EV Article",
          sourceUrl: "https://electrek.co/2026/12/29/fresh",
          publishedAt: "2026-12-29T23:00:00.000Z",
        },
        {
          articleId: "stale-old",
          title: "Stale EV Article from Last Week",
          sourceUrl: "https://electrek.co/2026/12/20/stale",
          publishedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
    },
    result: null,
    error: null,
    initialSelectedCount: (await ports.store.listSelectedArticles()).length,
  };
});

When("the DEN domain validates the request", async () => {
  try {
    ctx.result = await ctx.service.validateAndSelectFreshDigest(ctx.request!);
  } catch (err) {
    ctx.error = err;
  }
});

Then("it fails closed with an explicit error and zero state corruption", async () => {
  assert.ok(ctx.error instanceof FeedFreshnessSlaError, "Expected explicit FeedFreshnessSlaError");
  assert.equal(ctx.error.code, "STALE_ARTICLE");
  const selected = await ctx.ports.store.listSelectedArticles();
  assert.equal(selected.length, ctx.initialSelectedCount, "Zero partial articles may be selected on failure");
  const telemetry = await ctx.ports.store.listSuppressionTelemetry();
  assert.equal(telemetry.length, 1);
  assert.equal(telemetry[0].reason, "STALE_ARTICLE");
  assert.equal(telemetry[0].articleId, "stale-old");
  assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.article.stale_suppressed.v1"));
});
