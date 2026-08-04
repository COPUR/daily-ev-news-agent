import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Connectors: fully mocked (no network).
vi.mock("../src/services/connectors/rss.js", () => ({
  fetchRss: vi.fn(async () => ({
    records: [
      {
        externalId: "rss-1",
        title: "Tesla announces battery roadmap update (20 GWh)",
        url: "https://example.com/news/tesla-battery?utm_source=rss",
        publishedAt: new Date(),
        summary: "Tesla shared updates about battery production and BMS improvements.",
        payload: { sourceName: "rss-mock" },
      },
      {
        externalId: "rss-2",
        title: "Autonomous driving policy update in EU",
        url: "https://example.com/news/av-policy",
        publishedAt: new Date(),
        summary: "New rules for autonomous vehicles and software updates.",
        payload: { sourceName: "rss-mock" },
      },
      {
        externalId: "rss-old",
        title: "Old battery story (should be skipped by effective date window)",
        url: "https://example.com/news/old-story",
        publishedAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
        summary: "Older than lookback window; ingestion should skip it.",
        payload: { sourceName: "rss-mock" },
      },
    ],
    warnings: [],
    errors: [],
  })),
}));

vi.mock("../src/services/connectors/scrape.js", () => ({
  fetchScrape: vi.fn(async () => ({
    records: [
      {
        externalId: "scrape-1",
        title: "Tesla battery roadmap update (duplicate link without tracking)",
        url: "https://example.com/news/tesla-battery",
        publishedAt: new Date(),
        summary: "Duplicate story, second source.",
        payload: { sourceName: "scrape-mock" },
      },
      {
        externalId: "scrape-2",
        title: "BYD expands vehicle software stack",
        url: "https://example.com/news/byd-vehicle-software",
        publishedAt: new Date(),
        summary: "Vehicle software, OTA, and SDV platforms evolve.",
        payload: { sourceName: "scrape-mock" },
      },
    ],
    warnings: [],
    errors: [],
  })),
}));

vi.mock("../src/services/connectors/x.js", () => ({
  fetchX: vi.fn(async () => ({ records: [], warnings: ["X disabled in tests"], errors: [] })),
}));

vi.mock("../src/services/connectors/grok.js", () => ({
  fetchGrok: vi.fn(async () => ({ records: [], warnings: ["Grok disabled in tests"], errors: [] })),
}));

// Extraction: mock full-text retrieval to ensure "real content" is stored (not ad chrome).
vi.mock("../src/services/extraction.js", async () => {
  const actual = await vi.importActual<any>("../src/services/extraction.js");
  return {
    ...actual,
    extractFullTextFromUrl: vi.fn(async (url: string) => {
      const isTesla = url.includes("tesla-battery");
      const isByd = url.includes("byd-vehicle-software");
      const isAv = url.includes("av-policy");
      const text = [
        "Navigation",
        "ADVERTISEMENT Buy now and subscribe today.", // should be filtered by readability upstream, but enrichment stores returned text
        isTesla ? "Battery plant expansion reaches 20 GWh capacity. BMS software upgrades reported." : "",
        isByd ? "Vehicle software platform adds OTA improvements. SDV stack changes reported." : "",
        isAv ? "Autonomous vehicles regulation update. Driverless testing framework." : "",
      ].filter(Boolean).join("\n");

      return {
        text,
        language: "en",
        blocked: false,
        blockedReason: null,
        finalUrl: url,
      };
    }),
  };
});

// Newsletter refine: mock Turkish output by default (no network). A separate live HF test exists.
vi.mock("../src/services/newsletterRefine.js", () => ({
  refineNewsletterVariant: vi.fn(async () => ({
    headline: "Gunluk EV Bulteni",
    contentMarkdown: "# Gunluk EV Bulteni\n- [A1] Tesla batarya guncellemesi ([source](https://example.com/news/tesla-battery))",
    contentText: "Gunluk EV Bulteni\n- [A1] Tesla batarya guncellemesi (https://example.com/news/tesla-battery)",
    provider: "huggingface",
    promptSnapshot: { provider: "huggingface", mocked: true },
  })),
}));

import { SourceType } from "@prisma/client";

type TestContext = {
  tmpDir: string;
  dbPath: string;
  newsletterPath: string;
};

function createTempContext(): TestContext {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-e2e-"));
  const dbPath = path.join(tmpDir, "test.db");
  const newsletterPath = path.join(tmpDir, "newsletter_documents.json");

  const fixtureDb = path.resolve(process.cwd(), "tests", "fixtures", "ev_news_schema.db");
  fs.copyFileSync(fixtureDb, dbPath);
  fs.writeFileSync(newsletterPath, "[]\n", "utf-8");

  return { tmpDir, dbPath, newsletterPath };
}

let ctx: TestContext;
let prisma: any;
let app: any;

async function clearDb() {
  // Order matters due to FK constraints.
  await prisma.relatedLink.deleteMany();
  await prisma.dailyPostItem.deleteMany();
  await prisma.dailyPost.deleteMany();
  await prisma.article.deleteMany();
  await prisma.rawItem.deleteMany();
  await prisma.dedupCluster.deleteMany();
  await prisma.pipelineLog.deleteMany();
  await prisma.pipelineRun.deleteMany();
  await prisma.source.deleteMany();
}

async function seedSources() {
  await prisma.source.create({
    data: {
      sourceType: SourceType.rss,
      name: "RSS Mock",
      enabled: true,
      priority: 10,
      pollingMinutes: 0,
      tagsJson: JSON.stringify(["battery", "bms", "tesla"]),
      configJson: JSON.stringify({ url: "https://example.com/rss" }),
      authJson: null,
    },
  });

  await prisma.source.create({
    data: {
      sourceType: SourceType.scrape,
      name: "Scrape Mock",
      enabled: true,
      priority: 20,
      pollingMinutes: 0,
      tagsJson: JSON.stringify(["vehicle software", "sdv", "byd"]),
      configJson: JSON.stringify({
        listUrls: ["https://example.com/news"],
        articleLinkSelector: "a[href]",
        allowPatterns: ["/news/"],
        denyPatterns: ["/ads", "/sponsored"],
      }),
      authJson: null,
    },
  });
}

beforeAll(async () => {
  ctx = createTempContext();
  process.env.DATABASE_URL = `file:${ctx.dbPath}`;
  process.env.NEWSLETTER_NOSQL_PATH = ctx.newsletterPath;
  process.env.LLM_PROVIDER = "none";
  process.env.LOCAL_LLM_BASE_URL = "";
  process.env.REQUEST_RATE_LIMIT_SECONDS = "0";
  process.env.REQUEST_TIMEOUT_SECONDS = "5";
  process.env.OAUTH2_DPOP_ENABLED = "false";

  // Ensure the modules read the env above.
  vi.resetModules();

  prisma = (await import("../src/db/client.js")).prisma;
  await prisma.$connect();
  await clearDb();
  await seedSources();

  const router = (await import("../src/routes/api.js")).createApiRouter();
  app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use(router);
}, 20_000);

afterAll(async () => {
  try {
    await prisma?.$disconnect();
  } finally {
    if (ctx?.tmpDir) fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
  }
}, 20_000);

describe("Full system regression (API + pipeline + newsletter workflow)", () => {
  it("runs pipeline end-to-end, persists daily post, dedups duplicates, and writes a draft newsletter document", async () => {
    const run = await request(app)
      .post("/pipeline/run")
      .send({ forcePost: true, outputLanguage: "tr" }); // pipeline must still create EN draft

    expect(run.status).toBe(200);
    expect(run.body.status).toBe("success");
    expect(run.body.itemsIngested).toBeGreaterThan(0);
    expect(run.body.itemsNormalized).toBeGreaterThan(0);
    expect(run.body.generatedPostId).toBeTypeOf("number");

    // Verify the daily post is created and is English draft (pipeline language removed).
    const postId = run.body.generatedPostId as number;
    const post = await prisma.dailyPost.findUnique({ where: { id: postId } });
    expect(post).toBeTruthy();
    expect(String(post.headline || "").toLowerCase()).toContain("daily");
    expect(post.postDate).toBe(new Date().toISOString().slice(0, 10));

    // Verify duplicates were detected: two sources with same normalized URL.
    const duplicates = await prisma.article.count({ where: { status: "duplicate" } });
    expect(duplicates).toBeGreaterThanOrEqual(1);

    // Verify enrichment stored content that includes real article facts (not just ad chrome).
    const teslaArticle = await prisma.article.findFirst({ where: { url: { contains: "tesla-battery" } } });
    expect(teslaArticle?.fullText || "").toContain("20 GWh");

    // Verify newsletter draft document exists and includes the selected news.
    const latestDoc = await request(app).get("/newsletter/documents/latest");
    expect(latestDoc.status).toBe(200);
    expect(latestDoc.body.status).toBe("draft");
    expect(latestDoc.body.newsletter?.news_collections?.length).toBeGreaterThan(0);

    const collection = latestDoc.body.newsletter.news_collections[0];
    expect(collection.news?.length).toBeGreaterThan(0);
    const enVariant = collection.language_variants.find((v: any) => v.language === "en");
    expect(enVariant).toBeTruthy();
    expect(enVariant.post_status).toBe("preauth");

    // Manual/API run should not mark sources as fetched yet.
    const sourcesAfterRun = await prisma.source.findMany({ select: { id: true, lastFetchedAt: true } });
    expect(sourcesAfterRun.every((item: any) => item.lastFetchedAt === null)).toBe(true);
  }, 25_000);

  it("refines EN draft to TR, requires per-language approval, and keeps secrets out of source config writes", async () => {
    const latestDoc = await request(app).get("/newsletter/documents/latest");
    const documentId = latestDoc.body.id as string;
    const collectionId = latestDoc.body.newsletter.news_collections[0].collection_id as string;

    // Refinement: create Turkish variant (mocked).
    const refined = await request(app)
      .post(`/newsletter/documents/${encodeURIComponent(documentId)}/refine`)
      .send({
        collectionId,
        sourceLanguage: "en",
        targetLanguage: "tr",
        tone: "playful",
        contextLevel: "turkish,standard,automotive,ev",
        userInstruction: "",
      });

    expect(refined.status).toBe(200);
    const trVariant = refined.body.newsletter.news_collections[0].language_variants.find((v: any) => v.language === "tr");
    expect(trVariant).toBeTruthy();
    expect(trVariant.post_status).toBe("preauth");

    // Approval is per-language.
    const approveEn = await request(app)
      .post(`/newsletter/documents/${encodeURIComponent(documentId)}/authorize`)
      .send({ collectionId, language: "en", note: "approve en" });
    expect(approveEn.status).toBe(200);

    // Source due timestamps are written only after approval.
    const sourcesAfterApproval = await prisma.source.findMany({ select: { id: true, lastFetchedAt: true } });
    expect(sourcesAfterApproval.every((item: any) => item.lastFetchedAt !== null)).toBe(true);

    // Secret hygiene: reject attempts to store secrets in source config.
    const badSource = await request(app)
      .post("/sources")
      .send({
        sourceType: "rss",
        name: "Bad Secret Source",
        enabled: true,
        priority: 999,
        pollingMinutes: 1440,
        tagsJson: [],
        configJson: { apiKey: "hf_0000000000000000000000000000000000000000" }, // dummy, but should be rejected
      });
    expect(badSource.status).toBe(400);
    expect(String(badSource.body?.detail || "")).not.toContain("hf_");
    expect(String(badSource.body?.detail || "").toLowerCase()).toContain("secrets");
  }, 30_000);
});
