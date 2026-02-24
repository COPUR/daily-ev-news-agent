import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

type TestContext = {
  tmpDir: string;
  dbPath: string;
  newsletterPath: string;
};

function createTempContext(): TestContext {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-trend-filter-"));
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
  await prisma.relatedLink.deleteMany();
  await prisma.dailyPostItem.deleteMany();
  await prisma.dailyPost.deleteMany();
  await prisma.article.deleteMany();
  await prisma.rawItem.deleteMany();
  await prisma.dedupCluster.deleteMany();
  await prisma.pipelineLog.deleteMany();
  await prisma.pipelineRun.deleteMany();
  await prisma.newsletterDocumentRecord.deleteMany();
  await prisma.source.deleteMany();
}

beforeAll(async () => {
  ctx = createTempContext();
  process.env.DATABASE_URL = `file:${ctx.dbPath}`;
  process.env.NEWSLETTER_NOSQL_PATH = ctx.newsletterPath;
  process.env.LLM_PROVIDER = "none";

  vi.resetModules();
  prisma = (await import("../src/db/client.js")).prisma;
  await prisma.$connect();
  await clearDb();

  const source = await prisma.source.create({
    data: {
      sourceType: "rss",
      name: "Trend Source",
      enabled: true,
      priority: 10,
      pollingMinutes: 60,
      tagsJson: JSON.stringify([]),
      configJson: JSON.stringify({ url: "https://example.com/feed.xml" }),
      authJson: null,
    },
  });

  await prisma.article.createMany({
    data: [
      {
        sourceId: source.id,
        title: "Agentic security update",
        url: "https://example.com/openai",
        normalizedUrl: "https://example.com/openai",
        publishedAt: new Date(),
        topic: "OTHER",
        jargonScore: 6.2,
        trendPack: "openai_agentic_security",
        is2026Trend: true,
      },
      {
        sourceId: source.id,
        title: "Tesla zero-intervention commute",
        url: "https://example.com/tesla",
        normalizedUrl: "https://example.com/tesla",
        publishedAt: new Date(),
        topic: "AV",
        jargonScore: 4.1,
        trendPack: "tesla_zero_intervention_commute",
        is2026Trend: true,
      },
      {
        sourceId: source.id,
        title: "Generic EV market brief",
        url: "https://example.com/ev",
        normalizedUrl: "https://example.com/ev",
        publishedAt: new Date(),
        topic: "EV",
        jargonScore: 0.5,
        trendPack: null,
        is2026Trend: false,
      },
    ],
  });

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

describe("articles trend filters", () => {
  it("filters by trendPack", async () => {
    const res = await request(app).get("/articles/page?trendPack=openai_agentic_security");
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].trendPack).toBe("openai_agentic_security");
  });

  it("filters by is2026Trend and jargon range", async () => {
    const res = await request(app).get("/articles/page?is2026Trend=true&jargonMin=5&jargonMax=7");
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].is2026Trend).toBe(true);
    expect(Number(res.body.items[0].jargonScore)).toBeGreaterThanOrEqual(5);
  });
});
