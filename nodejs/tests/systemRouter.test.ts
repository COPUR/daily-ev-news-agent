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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-system-router-"));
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
let createSystemRouter: any;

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
  createSystemRouter = (await import("../src/routes/system.js")).createSystemRouter;
  await prisma.$connect();
  await clearDb();

  const source = await prisma.source.create({
    data: {
      sourceType: "rss",
      name: "System Router Source",
      enabled: true,
      priority: 5,
      pollingMinutes: 60,
      tagsJson: JSON.stringify([]),
      configJson: JSON.stringify({ url: "https://example.com/feed.xml" }),
      authJson: null,
    },
  });

  await prisma.article.create({
    data: {
      sourceId: source.id,
      title: "Metrics article",
      url: "https://example.com/a",
      normalizedUrl: "https://example.com/a",
      publishedAt: new Date(),
      topic: "OTHER",
      status: "new",
    },
  });

  await prisma.pipelineRun.create({
    data: {
      id: "system-run-1",
      trigger: "manual",
      status: "failed",
      startedAt: new Date(),
      finishedAt: new Date(),
      summaryJson: JSON.stringify({
        recovery: {
          recoveredSteps: 2,
          failedSteps: 1,
          totalRetryAttempts: 3,
          events: [
            { step: "ingestion", status: "recovered", attempts: 2 },
            { step: "dedup", status: "failed", attempts: 3 },
          ],
        },
      }),
      errorsCount: 1,
    },
  });

  await prisma.pipelineLog.createMany({
    data: [
      {
        runId: "system-run-1",
        level: "info",
        step: "ingestion",
        message: "Source ingested",
        sourceId: source.id,
        payloadJson: JSON.stringify({ foo: "bar" }),
      },
      {
        runId: "system-run-1",
        level: "warning",
        step: "dedup",
        message: "Dedup warning",
        sourceId: source.id,
        payloadJson: JSON.stringify({ warn: true }),
      },
    ],
  });

  app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use(createSystemRouter());
}, 20_000);

afterAll(async () => {
  try {
    await prisma?.$disconnect();
  } finally {
    if (ctx?.tmpDir) fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
  }
}, 20_000);

describe("system router", () => {
  it("returns paged logs with parsed payload json", async () => {
    const res = await request(app).get("/system/logs/page?runId=system-run-1&sortBy=ts&sortDir=asc");
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.items)).toBe(true);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(typeof res.body.items[0].payloadJson).toBe("object");
    expect(res.body.total).toBe(2);
  });

  it("returns recovery aggregate grouped by step", async () => {
    const res = await request(app).get("/system/recovery?days=14");
    expect(res.status).toBe(200);
    expect(Number(res.body.recoveredSteps)).toBe(2);
    expect(Number(res.body.failedSteps)).toBe(1);
    expect(Number(res.body.totalRetryAttempts)).toBe(3);
    const ingestion = Array.isArray(res.body.byStep)
      ? res.body.byStep.find((item: any) => item.step === "ingestion")
      : null;
    expect(ingestion).toBeTruthy();
    expect(Number(ingestion.recoveredCount)).toBe(1);
  });
});
