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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-posts-router-"));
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
let createPostsRouter: any;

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
  createPostsRouter = (await import("../src/routes/posts.js")).createPostsRouter;
  await prisma.$connect();
  await clearDb();

  const source = await prisma.source.create({
    data: {
      sourceType: "rss",
      name: "Posts Router Source",
      enabled: true,
      priority: 5,
      pollingMinutes: 60,
      tagsJson: JSON.stringify([]),
      configJson: JSON.stringify({ url: "https://example.com/feed.xml" }),
      authJson: null,
    },
  });

  const article = await prisma.article.create({
    data: {
      sourceId: source.id,
      title: "Post item article",
      url: "https://example.com/article",
      normalizedUrl: "https://example.com/article",
      publishedAt: new Date(),
      topic: "OTHER",
      status: "duplicate",
    },
  });

  await prisma.dailyPost.create({
    data: {
      postDate: "2026-02-25",
      headline: "Earlier post",
      contentMarkdown: "# earlier",
      contentText: "earlier",
      metadataJson: JSON.stringify({ v: 1 }),
      generatedBy: "pipeline",
    },
  });
  const postB = await prisma.dailyPost.create({
    data: {
      postDate: "2026-02-26",
      headline: "Latest post",
      contentMarkdown: "# latest",
      contentText: "latest",
      metadataJson: JSON.stringify({ v: 2 }),
      generatedBy: "pipeline",
    },
  });

  await prisma.dailyPostItem.create({
    data: {
      postId: postB.id,
      articleId: article.id,
      position: 1,
      rationale: "top pick",
    },
  });

  await prisma.pipelineRun.create({
    data: {
      id: "posts-run-1",
      trigger: "manual",
      status: "success",
      startedAt: new Date(),
      finishedAt: new Date(),
    },
  });

  app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use(createPostsRouter());
}, 20_000);

afterAll(async () => {
  try {
    await prisma?.$disconnect();
  } finally {
    if (ctx?.tmpDir) fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
  }
}, 20_000);

describe("posts router", () => {
  it("returns latest post with ordered items", async () => {
    const res = await request(app).get("/posts/latest");
    expect(res.status).toBe(200);
    expect(String(res.body.postDate)).toBe("2026-02-26");
    expect(Array.isArray(res.body.items)).toBe(true);
    expect(res.body.items).toHaveLength(1);
    expect(Number(res.body.items[0].position)).toBe(1);
  });

  it("returns 404 for unknown post date", async () => {
    const res = await request(app).get("/posts/2026-01-01");
    expect(res.status).toBe(404);
  });

  it("returns platform stats including duplicate count", async () => {
    const res = await request(app).get("/stats");
    expect(res.status).toBe(200);
    expect(Number(res.body.sources)).toBe(1);
    expect(Number(res.body.articles)).toBe(1);
    expect(Number(res.body.runs)).toBe(1);
    expect(Number(res.body.duplicates)).toBe(1);
  });
});
