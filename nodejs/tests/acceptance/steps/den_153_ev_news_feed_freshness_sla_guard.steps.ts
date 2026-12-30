import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Given, Then, When } from "@cucumber/cucumber";
import {
  EvNewsFeedFreshnessSlaGuardService,
  FeedFreshnessSlaError,
  createInMemoryFeedFreshnessSlaPorts,
  type FreshnessSlaBatchRequest,
  type FreshnessSlaSelectionResult,
} from "../../../src/services/ingestion/feedFreshnessSlaGuard.js";

type Den153Ctx = {
  ports: ReturnType<typeof createInMemoryFeedFreshnessSlaPorts>;
  service: EvNewsFeedFreshnessSlaGuardService;
  request: FreshnessSlaBatchRequest | null;
  result: FreshnessSlaSelectionResult | null;
  error: unknown;
  initialSelectedCount: number;
};

let ctx: Den153Ctx;

const FIXED_NOW = new Date("2026-12-30T12:00:00.000Z");

Given("the DEN service domain follows choreography reference {string}", (choreographyRef: string) => {
  const refPath = path.resolve(process.cwd(), "..", choreographyRef);
  assert.ok(fs.existsSync(refPath), `Missing choreography reference: ${choreographyRef}`);
  const ports = createInMemoryFeedFreshnessSlaPorts();
  const service = new EvNewsFeedFreshnessSlaGuardService(ports.store, ports.outbox, {
    maxAgeHours: 24,
    maxFutureSkewMinutes: 15,
    requireExplicitTimezone: true,
    now: () => FIXED_NOW,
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
    digestId: `${cardId}-digest-001`,
    articles: [
      {
        articleId: "art-fresh-1",
        title: "Megawatt Charging Standard Deployed on Highway Corridor",
        sourceUrl: "https://electrek.co/2026/12/30/megawatt-charging-corridor",
        publishedAt: "2026-12-30T09:30:00.000Z",
      },
      {
        articleId: "art-fresh-2",
        title: "Next-Gen LFP Battery Pack Cuts Cost per kWh",
        sourceUrl: "https://insideevs.com/news/2026/12/29/lfp-battery-cost",
        publishedAt: "2026-12-29T18:00:00+00:00",
      },
    ],
  };
  ctx.result = await ctx.service.selectFreshArticles(ctx.request);
});

Then("the operation completes atomically and records an auditable outcome", async () => {
  assert.ok(ctx.result);
  assert.equal(ctx.result.selectedCount, 2);
  const selected = await ctx.ports.store.listSelectedArticles();
  assert.equal(selected.length, 2);
  const audits = await ctx.ports.store.listAuditRecords();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].outcome, "SELECTED");
  assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.feed.freshness_verified.v1"));
});

Given("a malformed or out-of-policy request for {string}", async (cardId: string) => {
  const ports = createInMemoryFeedFreshnessSlaPorts();
  const service = new EvNewsFeedFreshnessSlaGuardService(ports.store, ports.outbox, {
    maxAgeHours: 24,
    maxFutureSkewMinutes: 15,
    requireExplicitTimezone: true,
    now: () => FIXED_NOW,
  });
  ctx = {
    ports,
    service,
    request: {
      digestId: `${cardId}-stale-digest-001`,
      articles: [
        {
          articleId: "art-fresh-ok",
          title: "Fresh EV Grid Storage Update",
          sourceUrl: "https://electrek.co/2026/12/30/grid-storage",
          publishedAt: "2026-12-30T11:00:00.000Z",
        },
        {
          articleId: "art-stale-old",
          title: "Outdated EV Rumor From Last Week",
          sourceUrl: "https://insideevs.com/news/2026/12/20/old-rumor",
          publishedAt: "2026-12-20T08:00:00.000Z",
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
    ctx.result = await ctx.service.selectFreshArticles(ctx.request!);
  } catch (err) {
    ctx.error = err;
  }
});

Then("it fails closed with an explicit error and zero state corruption", async () => {
  assert.ok(ctx.error instanceof FeedFreshnessSlaError, "Expected explicit FeedFreshnessSlaError");
  assert.equal(ctx.error.code, "STALE_ARTICLE_EXCEEDED_SLA");
  const selected = await ctx.ports.store.listSelectedArticles();
  assert.equal(selected.length, ctx.initialSelectedCount, "Zero partial articles may be committed on SLA failure");
  const suppressed = await ctx.ports.store.listSuppressedTelemetry();
  assert.equal(suppressed.length, 1);
  assert.equal(suppressed[0].reason, "STALE_ARTICLE_EXCEEDED_SLA");
  assert.ok(ctx.ports.outboxEvents().some((e) => e.type === "den.news.article.stale_suppressed.v1"));
});
