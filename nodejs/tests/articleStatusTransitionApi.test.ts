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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-status-transition-"));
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
let articleId = 0;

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
      name: "Status Source",
      enabled: true,
      priority: 5,
      pollingMinutes: 60,
      tagsJson: JSON.stringify(["AI"]),
      configJson: JSON.stringify({ url: "https://example.com/feed.xml" }),
      authJson: null,
    },
  });
  const created = await prisma.article.create({
    data: {
      sourceId: source.id,
      title: "Low signal row",
      url: "https://example.com/ignored",
      normalizedUrl: "https://example.com/ignored",
      publishedAt: new Date(),
      topic: "OTHER",
      status: "ignored",
    },
  });
  articleId = created.id;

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

describe("article status transition API", () => {
  it("rejects invalid ignored -> selected transition", async () => {
    const res = await request(app)
      .patch(`/articles/${articleId}/status`)
      .send({ status: "selected" });

    expect(res.status).toBe(409);
    expect(String(res.body?.code || "")).toBe("content_invariant_violation");
    const violations = Array.isArray(res.body?.violations) ? res.body.violations : [];
    expect(violations.some((item: any) => item.code === "invalid_article_status_transition")).toBe(true);
  });

  it("accepts ignored -> new transition", async () => {
    const res = await request(app)
      .patch(`/articles/${articleId}/status`)
      .send({ status: "new" });

    expect(res.status).toBe(200);
    expect(String(res.body?.status || "")).toBe("new");
  });
});

