import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";

vi.mock("../src/services/connectors/rss.js", () => ({
  fetchRss: vi.fn(async () => ({
    records: [
      {
        externalId: "ok-1",
        title: "Codex-Spark enables long-horizon agentic tasks",
        url: "https://example.com/ok-1",
        publishedAt: new Date("2026-02-16T10:00:00Z"),
        summary: "Agentic security and stateful memory compaction updates.",
        payload: { source: "mock-rss" },
      },
      {
        externalId: "bad-1",
        title: "Rumor roundup",
        url: "https://example.com/bad-1",
        publishedAt: new Date("2026-02-16T09:00:00Z"),
        summary: "Rumor-only content.",
        payload: { source: "mock-rss" },
      },
    ],
    warnings: [],
    errors: [],
  })),
}));

vi.mock("../src/services/connectors/scrape.js", () => ({
  fetchScrape: vi.fn(async () => ({ records: [], warnings: [], errors: [] })),
}));

vi.mock("../src/services/connectors/x.js", () => ({
  fetchX: vi.fn(async () => ({ records: [], warnings: [], errors: [] })),
}));

vi.mock("../src/services/connectors/grok.js", () => ({
  fetchGrok: vi.fn(async () => ({ records: [], warnings: [], errors: [] })),
}));

type TestContext = {
  tmpDir: string;
  dbPath: string;
  newsletterPath: string;
};

function createTempContext(): TestContext {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-signal-api-"));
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

describe("source signal preview API", () => {
  it("returns taxonomy packs", async () => {
    const res = await request(app).get("/taxonomy/packs");
    expect(res.status).toBe(200);
    const groups = Array.isArray(res.body?.groups) ? res.body.groups : [];
    const labels = groups.map((item: any) => String(item?.label || ""));
    expect(labels).toEqual(
      expect.arrayContaining(["NVIDIA/Physical AI", "Tesla/FSD", "OpenAI/Agentic", "General"]),
    );
  });

  it("previews scrape + signal decision counts", async () => {
    const created = await prisma.source.create({
      data: {
        sourceType: "rss",
        name: "Signal Preview Source",
        enabled: true,
        priority: 10,
        pollingMinutes: 60,
        tagsJson: JSON.stringify([]),
        configJson: JSON.stringify({
          url: "https://example.com/feed.xml",
          includeKeywords: ["agentic", "security"],
          excludeKeywords: ["rumor"],
          termPacks: ["openai_agentic_security", "openai_codex_spark", "openai_long_horizon_tasks"],
          minSignalScore: 2.0,
        }),
        authJson: null,
      },
    });

    const res = await request(app)
      .post("/sources/test-scrape")
      .send({ sourceId: created.id, limit: 10 });

    expect(res.status).toBe(200);
    expect(res.body.fetchedCount).toBe(2);
    expect(res.body.acceptedCount).toBe(1);
    expect(res.body.rejectedCount).toBe(1);

    const items = Array.isArray(res.body.items) ? res.body.items : [];
    const rejected = items.find((item: any) => item.accepted === false);
    expect(String(rejected?.skipReason || "")).toContain("exclude_keyword");
  });

  it("includes signal accepted/rejected aggregates in source health", async () => {
    const source = await prisma.source.create({
      data: {
        sourceType: "rss",
        name: "Signal Health Source",
        enabled: true,
        priority: 20,
        pollingMinutes: 60,
        tagsJson: JSON.stringify([]),
        configJson: JSON.stringify({ url: "https://example.com/health.xml" }),
        authJson: null,
      },
    });
    await prisma.pipelineRun.create({
      data: {
        id: "run-signal-health",
        trigger: "manual",
        status: "success",
      },
    });
    await prisma.pipelineLog.create({
      data: {
        runId: "run-signal-health",
        sourceId: source.id,
        level: "info",
        step: "ingestion",
        message: "Source ingested: Signal Health Source",
        payloadJson: JSON.stringify({
          fetched: 4,
          ingested: 4,
          signalAcceptedCount: 3,
          signalRejectedCount: 1,
        }),
      },
    });

    const res = await request(app).get(`/sources/health?sourceIds=${source.id}&window=20`);
    expect(res.status).toBe(200);
    const row = Array.isArray(res.body) ? res.body[0] : null;
    expect(row).toBeTruthy();
    expect(row.signalAcceptedCount).toBe(3);
    expect(row.signalRejectedCount).toBe(1);
  });
});
