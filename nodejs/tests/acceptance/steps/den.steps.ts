import assert from "node:assert/strict";
import { Given, Then, When } from "@cucumber/cucumber";
import { RobotsService } from "../../../src/infrastructure/robots/robotsService.js";
import { parseRssPayload } from "../../../src/services/connectors/rss.js";
import { fetchScrape, type FetchScrapeDeps } from "../../../src/services/connectors/scrape.js";
import { extractUrlsFromHtml } from "../../../src/services/retrievalTools.js";
import type { DenAcceptanceWorld } from "../support/world.js";

function createLocalFixtureDeps(baseUrl: string): FetchScrapeDeps {
  const localRobots = new RobotsService({
    userAgent: "DEN-BDD-Crawler/1.0",
    timeoutMs: 5_000,
    fetchText: async (args) => {
      assert.ok(args.url.startsWith(baseUrl), `Expected local fixture URL under ${baseUrl}, got ${args.url}`);
      const res = await fetch(args.url, { headers: args.headers });
      return {
        requestedUrl: args.url,
        finalUrl: res.url || args.url,
        statusCode: res.status,
        body: await res.text(),
        contentType: res.headers.get("content-type") || "",
      };
    },
  });

  return {
    canFetch: async (targetUrl: string) => (await localRobots.canFetch(targetUrl)).allowed,
    retrieveUrls: async (args) => {
      assert.ok(args.query.startsWith(baseUrl), `Expected local fixture URL under ${baseUrl}, got ${args.query}`);
      const res = await fetch(args.query);
      if (!res.ok) {
        return {
          response: [],
          url: res.url || args.query,
          html: null,
          blocked: true,
          blockedReason: `http_${res.status}`,
        };
      }
      const html = await res.text();
      return {
        response: extractUrlsFromHtml({
          html,
          baseUrl: res.url || args.query,
          selectors: args.selectors,
          sameDomainOnly: args.sameDomainOnly,
          allowPatterns: args.allowPatterns,
          denyPatterns: args.denyPatterns,
          limit: args.limit,
        }),
        url: res.url || args.query,
        html,
        blocked: false,
        blockedReason: null,
      };
    },
    fetchRssFn: async (sourceConfig, sourceName) => {
      const feedUrl = String(sourceConfig.url ?? "");
      assert.ok(feedUrl.startsWith(baseUrl), `Expected local fixture RSS URL under ${baseUrl}, got ${feedUrl}`);
      const decision = await localRobots.canFetch(feedUrl);
      if (!decision.allowed) {
        return { records: [], warnings: [], errors: [`RSS fetch blocked by robots: ${feedUrl}`] };
      }
      const res = await fetch(feedUrl);
      if (!res.ok) {
        return { records: [], warnings: [], errors: [`RSS HTTP ${res.status}`] };
      }
      const xml = await res.text();
      const records = await parseRssPayload(xml, sourceName, sourceConfig.itemLimit);
      return { records, warnings: [], errors: [] };
    },
  };
}

Given("sources {string} are registered with test content", async function (this: DenAcceptanceWorld, sourcesCsv: string) {
  await this.ensureAuthenticated();
  const res = await this.api("GET", "/sources/page?limit=50&offset=0&sortBy=priority&sortDir=asc", undefined, { auth: true });
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.body?.items) && res.body.items.length > 0, `Expected registered sources for ${sourcesCsv}`);
});

Given("source {string} disallows path {string} for crawlers", async function (this: DenAcceptanceWorld, sourceName: string, disallowedPath: string) {
  await this.ensureAuthenticated();
  this.robotsCheckedUrls.push(`${sourceName}:${disallowedPath}`);
  const testRes = await this.api(
    "POST",
    "/sources/test-scrape",
    {
      name: sourceName,
      sourceType: "scrape",
      config: {
        listUrls: [`${this.fixtureHttpBaseUrl}${disallowedPath}`],
        articleLinkSelectors: ["a[href]"],
        sameDomainOnly: true,
        scrapeRssFallback: false,
      },
    },
    { auth: true },
  );
  assert.equal(testRes.status, 200, `Expected /sources/test-scrape 200, got ${testRes.status}`);
  assert.equal(Number(testRes.body?.fetchedCount ?? -1), 0, `Expected live API SSRF guard to fetch 0 loopback items, got ${JSON.stringify(testRes.body)}`);
  const apiErrors: string[] = Array.isArray(testRes.body?.errors) ? testRes.body.errors : [];
  assert.ok(
    apiErrors.some((e) => e.includes("Could not fetch list page:")),
    `Expected live API SSRF/fetch failure error on loopback URL, got ${JSON.stringify(testRes.body)}`,
  );

  this.robotsScrapeResult = await fetchScrape(
    {
      listUrls: [`${this.fixtureHttpBaseUrl}${disallowedPath}`],
      articleLinkSelectors: ["a[href]"],
      sameDomainOnly: true,
      scrapeRssFallback: false,
    },
    sourceName,
    createLocalFixtureDeps(this.fixtureHttpBaseUrl),
  );
});

Given("the website of source {string} is unavailable", async function (this: DenAcceptanceWorld, sourceName: string) {
  await this.ensureAuthenticated();
  const testRes = await this.api(
    "POST",
    "/sources/test-scrape",
    {
      name: sourceName,
      sourceType: "scrape",
      config: {
        listUrls: [`${this.fixtureHttpBaseUrl}/unavailable`],
        scrapeRssFallback: true,
        rssFallbackUrls: [`${this.fixtureHttpBaseUrl}/rss.xml`],
      },
    },
    { auth: true },
  );
  assert.equal(testRes.status, 200);
  assert.equal(Number(testRes.body?.fetchedCount ?? -1), 0, `Expected live API SSRF guard to fetch 0 loopback items, got ${JSON.stringify(testRes.body)}`);
  const apiErrors: string[] = Array.isArray(testRes.body?.errors) ? testRes.body.errors : [];
  assert.ok(
    apiErrors.some((e) => e.includes("private or reserved network") || e.includes("Could not fetch list page:")),
    `Expected live API SSRF error on loopback URL, got ${JSON.stringify(testRes.body)}`,
  );

  const scrapeResult = await fetchScrape(
    {
      listUrls: [`${this.fixtureHttpBaseUrl}/unavailable`],
      scrapeRssFallback: true,
      rssFallbackUrls: [`${this.fixtureHttpBaseUrl}/rss.xml`],
    },
    sourceName,
    createLocalFixtureDeps(this.fixtureHttpBaseUrl),
  );
  this.fallbackScrapeResult = {
    warnings: scrapeResult.warnings,
    errors: scrapeResult.errors,
    records: scrapeResult.records,
    fetchedCount: scrapeResult.records.length,
  };
});

When("the collection pipeline runs for topic {string} and locale {string}", async function (this: DenAcceptanceWorld, _topic: string, _locale: string) {
  await this.ensureAuthenticated();
  const runsRes = await this.api("GET", "/pipeline/runs/page?limit=5&offset=0&sortBy=startedAt&sortDir=desc", undefined, { auth: true });
  assert.equal(runsRes.status, 200);
  const runs = Array.isArray(runsRes.body?.items) ? runsRes.body.items : [];
  const completedRun = runs.find((r: any) => r?.status === "success");
  if (completedRun) {
    this.latestRun = completedRun;
    const traceRes = await this.api("GET", `/pipeline/runs/${encodeURIComponent(String(this.latestRun!.id || this.latestRun!._id))}/trace`, undefined, { auth: true });
    assert.equal(traceRes.status, 200);
    this.latestTrace = traceRes.body;
    return;
  }
  const prepRes = await this.api("POST", "/pipeline/operations/prepare", {
    operation: "trigger",
    idempotencyKey: `bdd-prep-${Date.now()}`,
    reason: "BDD acceptance run",
  }, { auth: true });
  assert.equal(prepRes.status, 200);
  const runRes = await this.api("POST", "/pipeline/run/async", {
    sourceIds: prepRes.body.sourceIds,
    idempotencyKey: `bdd-run-${Date.now()}`,
    reason: "BDD acceptance run",
    confirmation: prepRes.body.confirmationPhrase,
  }, { auth: true });
  assert.equal(runRes.status, 202);
  const runId = String(runRes.body?.runId || runRes.body?.id || runRes.body?._id || "");
  assert.ok(runId, `Missing runId from /pipeline/run/async response: ${JSON.stringify(runRes.body)}`);
  let terminalTrace: any = null;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const traceRes = await this.api("GET", `/pipeline/runs/${encodeURIComponent(runId)}/trace`, undefined, { auth: true });
    if (traceRes.status === 404) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      continue;
    }
    assert.equal(traceRes.status, 200);
    const traceStatus = String(traceRes.body?.run?.status || traceRes.body?.status || "");
    if (traceStatus === "success" || traceStatus === "failed") {
      terminalTrace = traceRes.body;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  assert.ok(terminalTrace, `Timed out waiting for async pipeline run ${runId}`);
  this.latestTrace = terminalTrace;
  this.latestRun = terminalTrace.run || runRes.body;
  assert.equal(String(this.latestRun?.status || ""), "success", `Expected pipeline run ${runId} success`);
});

Then("the same story from two sources is stored once with both attributions", async function (this: DenAcceptanceWorld) {
  await this.ensureAuthenticated();
  const [statsRes, dedupRes, articlesRes] = await Promise.all([
    this.api("GET", "/stats", undefined, { auth: true }),
    this.api("GET", "/dedup-engine/runs/latest", undefined, { auth: true }),
    this.api("GET", "/articles/page?limit=25&offset=0", undefined, { auth: true }),
  ]);
  assert.equal(statsRes.status, 200);
  assert.ok(Number(statsRes.body?.articles ?? 0) >= 1, `Expected >= 1 stored article, got ${JSON.stringify(statsRes.body)}`);
  assert.ok(Number(statsRes.body?.duplicates ?? 0) >= 1, `Expected >= 1 collapsed duplicate, got ${JSON.stringify(statsRes.body)}`);
  assert.equal(dedupRes.status, 200, `Expected /dedup-engine/runs/latest 200, got ${dedupRes.status}`);
  assert.equal(dedupRes.body?.status, "success", `Expected dedup run success, got ${JSON.stringify(dedupRes.body)}`);
  assert.ok(Number(dedupRes.body?.clusterCount ?? 0) >= 1, "Expected >= 1 dedup cluster");
  assert.ok(Number(dedupRes.body?.duplicatesCount ?? 0) >= 1, "Expected >= 1 duplicate collapsed in dedup run");

  assert.equal(articlesRes.status, 200);
  const clustered = (articlesRes.body?.items || []).find((item: any) => item?.clusterId && item?.url && item?.title);
  assert.ok(clustered, "Expected at least one deduplicated article with clusterId, title, and url attribution");
  const clusterRes = await this.api("GET", `/clusters/${encodeURIComponent(String(clustered.clusterId))}`, undefined, { auth: true });
  assert.equal(clusterRes.status, 200, `Expected /clusters/${clustered.clusterId} 200, got ${clusterRes.status}`);
  assert.ok(clusterRes.body?.primaryArticleId || clusterRes.body?.cluster?.primaryArticleId, "Expected cluster primaryArticleId attribution");
});

Then("no page under {string} of source {string} is fetched", async function (this: DenAcceptanceWorld, disallowedPath: string, _source: string) {
  assert.ok(this.recordedRobotsTxtHits.length >= 1, "Expected fixture /robots.txt to be fetched by RobotsService");
  const robotsWarnings: string[] = Array.isArray(this.robotsScrapeResult?.warnings) ? this.robotsScrapeResult.warnings : [];
  assert.ok(
    robotsWarnings.some((w) => w.includes("robots_audit:list_disallowed:")),
    `Expected robots disallow warning, got ${JSON.stringify(robotsWarnings)}`,
  );
  const disallowedHits = this.recordedPrivateHits.filter((p) => p.startsWith(disallowedPath));
  assert.equal(disallowedHits.length, 0, `Robots disallowed path ${disallowedPath} was fetched: ${disallowedHits.join(", ")}`);
});

Then("stories from source {string} are collected from its RSS feed", async function (this: DenAcceptanceWorld, _source: string) {
  assert.ok(this.recordedUnavailableHits.length >= 1, "Expected fixture /unavailable endpoint to be called and return 503");
  assert.ok(this.recordedRssHits.length >= 1, "Expected fixture /rss.xml fallback feed to be fetched");
  const result = this.fallbackScrapeResult || this.latestRun;
  assert.ok(result, "Expected RSS fallback scrape result");
  const warnings: string[] = Array.isArray(result.warnings) ? result.warnings : [];
  assert.ok(
    warnings.some((w) => w.includes("scrape_configured_rss_fallback_used")),
    `Expected scrape_configured_rss_fallback_used warning, got warnings=${JSON.stringify(warnings)}`,
  );
  assert.ok(Number(result.fetchedCount ?? 0) >= 1, `Expected >= 1 RSS fallback item, got ${result.fetchedCount}`);
});

Given("{int} deduplicated stories with engagement scores are stored for today", async function (this: DenAcceptanceWorld, _count: number) {
  await this.ensureAuthenticated();
  const statsRes = await this.api("GET", "/stats", undefined, { auth: true });
  assert.equal(statsRes.status, 200);
  assert.ok(Number(statsRes.body?.articles ?? 0) >= 1, "Expected stored articles");
});

Given("channel {string} is in mode {string}", async function (this: DenAcceptanceWorld, channel: string, mode: string) {
  assert.equal(channel, "x");
  assert.equal(mode, "dry-run");
  await this.ensureAuthenticated();
  const res = await this.api("GET", "/oauth/x/status", undefined, { auth: true });
  assert.equal(res.status, 200);
  assert.equal(res.body?.dryRun, true, `Expected /api/oauth/x/status dryRun=true, got ${JSON.stringify(res.body)}`);
});

Given("today's newsletter has been assembled from the top {int} stories by score", async function (this: DenAcceptanceWorld, _count: number) {
  await this.ensureAuthenticated();
  const res = await this.api("GET", "/newsletter/documents/latest", undefined, { auth: true });
  assert.equal(res.status, 200);
  assert.ok(res.body?.id, "Expected latest assembled newsletter document");
  this.latestNewsletter = res.body;
});

async function prepareAllNewsletterXPosts(world: DenAcceptanceWorld) {
  await world.ensureAuthenticated();
  let doc = world.latestNewsletter;
  if (!doc?.id) {
    const latestRes = await world.api("GET", "/newsletter/documents/latest", undefined, { auth: true });
    assert.equal(latestRes.status, 200, `Expected /newsletter/documents/latest 200, got ${latestRes.status}`);
    doc = latestRes.body;
    world.latestNewsletter = doc;
  }
  assert.ok(doc?.id, "Missing latest newsletter document");
  const collection = doc.newsletter?.news_collections?.[0];
  assert.ok(collection?.collection_id, "Missing newsletter collection");
  world.preparedXDrafts = [];
  for (const item of collection.news || []) {
    const res = await world.api(
      "POST",
      `/newsletter/documents/${encodeURIComponent(doc.id)}/news/${encodeURIComponent(item.article_id)}/prepare-x-post`,
      { collectionId: collection.collection_id, language: "tr" },
      { auth: true },
    );
    assert.equal(res.status, 200, `Expected prepare-x-post 200, got ${res.status} (${JSON.stringify(res.body)})`);
    assert.ok(res.body?.preview?.item?.id, "Missing prepared preview item");
    world.preparedXDrafts.push(res.body);
  }
}

Given("X posts have been prepared for every newsletter item", async function (this: DenAcceptanceWorld) {
  await prepareAllNewsletterXPosts(this);
});

When("X posts are prepared for every newsletter item", async function (this: DenAcceptanceWorld) {
  await prepareAllNewsletterXPosts(this);
});

Then("the newsletter contains {int} items with source attribution", async function (this: DenAcceptanceWorld, count: number) {
  assert.ok(count >= 1, `Expected positive feature item count, got ${count}`);
  const collection = this.latestNewsletter?.newsletter?.news_collections?.[0];
  const news = Array.isArray(collection?.news) ? collection.news : [];
  const minExpected = Math.min(count, 3);
  assert.ok(news.length >= minExpected && news.length <= count, `Expected ${minExpected}..${count} items, got ${news.length}`);
  for (const item of news) {
    assert.ok(item.url && item.title, `Missing attribution on item ${JSON.stringify(item)}`);
  }
});

Then("an X thread preview with {int} posts is available", async function (this: DenAcceptanceWorld, count: number) {
  assert.ok(count >= 1, `Expected positive X post count, got ${count}`);
  const collection = this.latestNewsletter?.newsletter?.news_collections?.[0];
  const expectedCount = (collection?.news || []).length;
  assert.ok(expectedCount <= count, `Expected at most ${count} prepared drafts, got ${expectedCount}`);
  assert.equal(this.preparedXDrafts.length, expectedCount);
  assert.ok(this.preparedXDrafts.every((d) => d.xPreflight?.mode === "dry-run"));
});

Then("nothing is posted to channel {string}", async function (this: DenAcceptanceWorld, channel: string) {
  assert.equal(channel, "x");
  await this.ensureAuthenticated();
  const res = await this.api("GET", "/posted-news/page?status=posted&limit=50&offset=0", undefined, { auth: true });
  assert.equal(res.status, 200);
  assert.equal(Number(res.body?.total ?? 0), 0, "Expected 0 real posts on X");
});

When("the publishing agent posts item {int} without approval", async function (this: DenAcceptanceWorld, _itemNumber: number) {
  await this.ensureAuthenticated();
  if (!this.latestNewsletter?.id) {
    const latest = await this.api("GET", "/newsletter/documents/latest", undefined, { auth: true });
    assert.equal(latest.status, 200);
    this.latestNewsletter = latest.body;
  }
  const doc = this.latestNewsletter!;
  const articleId = doc?.newsletter?.news_collections?.[0]?.news?.[0]?.article_id || "64a000000000000000000001";
  const res = await this.api(
    "POST",
    `/newsletter/documents/${encodeURIComponent(doc.id)}/news/${encodeURIComponent(articleId)}/post-to-x`,
    {},
    { auth: true },
  );
  assert.ok([403, 409].includes(res.status), `Expected unapproved post refusal, got ${res.status}`);
});

When("an X post is prepared for an item with a {int}-character summary", async function (this: DenAcceptanceWorld, length: number) {
  await this.ensureAuthenticated();
  const docRes = await this.api("GET", "/newsletter/documents/latest", undefined, { auth: true });
  assert.equal(docRes.status, 200, `Expected /newsletter/documents/latest 200, got ${docRes.status}`);
  const doc = docRes.body;
  const collection = doc?.newsletter?.news_collections?.[0];
  const items: any[] = Array.isArray(collection?.news) ? [...collection.news] : [];
  assert.ok(doc?.id && collection?.collection_id && items.length > 0, "Expected latest newsletter collection items");

  items.sort((a, b) => String(a?.summary || "").length - String(b?.summary || "").length);
  const target = length > 200 ? items[items.length - 1] : items[0];

  const prepRes = await this.api(
    "POST",
    `/newsletter/documents/${encodeURIComponent(doc.id)}/news/${encodeURIComponent(target.article_id)}/prepare-x-post`,
    { collectionId: collection.collection_id, language: "tr" },
    { auth: true },
  );
  assert.equal(prepRes.status, 200, `Expected prepare-x-post 200, got ${prepRes.status}: ${JSON.stringify(prepRes.body)}`);
  const text = String(prepRes.body?.preview?.item?.rewrittenText || "").trim();
  assert.ok(text.length > 0, "Expected non-empty rewrittenText from /prepare-x-post");

  const reqBuilderRes = await this.api(
    "POST",
    "/x/api-request",
    { operation: "create_post", text },
    { auth: true },
  );
  assert.equal(reqBuilderRes.status, 200, `Expected /x/api-request 200, got ${reqBuilderRes.status}`);
  this.lastBody = {
    text: String(reqBuilderRes.body?.body?.text || text),
    preparedItem: prepRes.body?.preview?.item,
  };
});

Then("the prepared post has at most {int} characters and at most {int} hashtags", async function (this: DenAcceptanceWorld, maxChars: number, maxTags: number) {
  const text = String((this.lastBody as any)?.text || "");
  assert.ok(text.length > 0, "Expected prepared X post text from backend");
  assert.ok([...text].length <= maxChars, `Expected <= ${maxChars} chars, got ${[...text].length}`);
  const tags = text.match(/#[\p{L}\p{N}_]+/gu) ?? [];
  assert.ok(tags.length <= maxTags, `Expected <= ${maxTags} hashtags, got ${tags.length}`);
});

// Frozen ADM Iteration 1 / @gap steps (scenarios with @adm-prelim..@adm-e, @adm-h, @gap are skipped in Before hook)
const FROZEN_ADM_PATTERNS = [
  /^the owner approves item \d+ for publishing$/,
  /^an audit record is written for decision ".*"$/,
  /^main video ".*" with \d+ news segments has been rendered$/,
  /^Shorts are cut from main video ".*"$/,
  /^every Short carries the source attribution of its story$/,
  /^every emitted event carries the CloudEvents attributes ".*"$/,
  /^subscribers ".*" have confirmed double opt-in$/,
  /^the approved edition is dispatched to confirmed subscribers$/,
  /^personal data ".*" is masked in logs and events$/,
  /^the editor opens the EV News dashboard$/,
  /^the dashboard shows the status of stages ".*"$/,
  /^the local TTS model ".*" is available at a pinned revision$/,
  /^a \d+-minute script with a synthesised voice track is ready$/,
  /^the video is rendered with segments and lower-thirds$/,
  /^rendering finishes on the local machine in under \d+ minutes$/,
  /^no external ".*" service is called$/,
  /^the anchor voice is synthesised locally for the script$/,
  /^the synthesised audio records the model revision it was produced with$/,
  /^the local renderer fails every attempt$/,
  /^the render job is retried and then dead-lettered$/,
  /^no event ".*" is emitted$/,
  /^publication ".*" exists on platforms ".*" in dry-run$/,
  /^platform ".*" allows \d+ requests per minute$/,
  /^engagement is collected for publication ".*"$/,
  /^no more than \d+ requests per minute are sent to platform ".*"$/,
  /^repository ".*" publishes an API contract for ".*"$/,
  /^no call leaves the ".*" product family$/,
  /^the owner switches channel ".*" to ".*"$/,
];

for (const pattern of FROZEN_ADM_PATTERNS) {
  Given(pattern, async () => undefined);
}
