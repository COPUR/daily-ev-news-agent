import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type TestContext = {
  tmpDir: string;
  dbPath: string;
  newsletterPath: string;
};

function createTempContext(): TestContext {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-health-sanity-"));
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
  await prisma.articleVariant.deleteMany();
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

beforeEach(async () => {
  await clearDb();
});

afterAll(async () => {
  try {
    await prisma?.$disconnect();
  } finally {
    if (ctx?.tmpDir) fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
  }
}, 20_000);

describe("/health/verbose sanity checks", () => {
  it("marks inactive LLM providers as skip when probe is disabled", async () => {
    const res = await request(app).get("/health/verbose?probe=false");
    expect(res.status).toBe(200);

    const checks = Array.isArray(res.body?.checks) ? res.body.checks : [];
    const get = (id: string) => checks.find((item: any) => item.id === id);

    expect(get("llm.openai")?.status).toBe("skip");
    expect(get("llm.xai")?.status).toBe("skip");
    expect(get("llm.huggingface")?.status).toBe("skip");
    expect(get("llm.ollama")?.status).toBe("skip");
    expect(get("llm.local")?.status).toBe("skip");
  });

  it("flags scraper sanity as fail when scrape sources only show blocked/errors", async () => {
    const source = await prisma.source.create({
      data: {
        sourceType: "scrape",
        name: "Blocked Scrape Source",
        enabled: true,
        priority: 10,
        pollingMinutes: 60,
        tagsJson: JSON.stringify([]),
        configJson: JSON.stringify({ listUrls: ["https://example.com/news"] }),
        authJson: null,
      },
    });

    const runId = "run-scraper-fail";
    await prisma.pipelineRun.create({
      data: {
        id: runId,
        trigger: "manual",
        status: "failed",
      },
    });

    await prisma.pipelineLog.createMany({
      data: [
        {
          runId,
          sourceId: source.id,
          level: "warning",
          step: "ingestion",
          message: "[Blocked Scrape Source] source_blocked:https://example.com/news:status:403",
        },
        {
          runId,
          sourceId: source.id,
          level: "error",
          step: "ingestion",
          message: "[Blocked Scrape Source] Could not fetch list page: https://example.com/news",
        },
      ],
    });

    const res = await request(app).get("/health/verbose?probe=false");
    expect(res.status).toBe(200);
    const checks = Array.isArray(res.body?.checks) ? res.body.checks : [];
    const check = checks.find((item: any) => item.id === "sanity.scraper");
    expect(check).toBeTruthy();
    expect(check.status).toBe("fail");
    expect(String(check.message || "").toLowerCase()).toContain("blocking/errors");
    expect(Number(check.details?.enabledScrapeSources || 0)).toBe(1);
    expect(Number(check.details?.successfulSources || 0)).toBe(0);
  });

  it("flags converter sanity as fail when Turkish citation trace is invalid", async () => {
    const runId = "run-converter-fail";
    await prisma.pipelineRun.create({
      data: {
        id: runId,
        trigger: "manual",
        status: "success",
      },
    });
    await prisma.pipelineLog.create({
      data: {
        runId,
        level: "warning",
        step: "turkish_news",
        message: "Turkish news variant failed (articleId=1)",
        payloadJson: JSON.stringify({ error: "quota_exceeded" }),
      },
    });

    const now = new Date().toISOString();
    await prisma.newsletterDocumentRecord.create({
      data: {
        id: "doc-converter-fail",
        postDate: "2026-02-17",
        dailyPostId: 1,
        pipelineRunId: runId,
        status: "draft",
        documentJson: JSON.stringify({
          id: "doc-converter-fail",
          post_date: "2026-02-17",
          daily_post_id: 1,
          pipeline_run_id: runId,
          status: "draft",
          created_at: now,
          updated_at: now,
          newsletter: {
            newsletter_id: "daily-2026-02-17",
            news_collections: [
              {
                collection_id: "collection-2026-02-17",
                news: [
                  {
                    article_id: 1,
                    citation_id: "A1",
                    title: "Sample Story",
                    url: "https://example.com/story",
                    summary: "Sample summary",
                  },
                ],
                citation_catalog: [
                  {
                    citation_id: "A1",
                    article_id: 1,
                    title: "Sample Story",
                    url: "https://example.com/story",
                  },
                ],
                language_variants: [
                  {
                    language: "en",
                    headline: "Daily EV Briefing",
                    content_markdown: "- [A1] Sample ([source](https://example.com/story))",
                    content_text: "- [A1] Sample (https://example.com/story)",
                    tone: "neutral",
                    context_level: "standard",
                    updated_at: now,
                    post_status: "authorized",
                  },
                  {
                    language: "tr",
                    headline: "Gunluk EV Ozeti",
                    content_markdown: "- Ornek madde",
                    content_text: "- Ornek madde",
                    tone: "playful",
                    context_level: "turkish,standard,automotive,ev",
                    updated_at: now,
                    post_status: "preauth",
                    citation_validation: {
                      required_citations: ["A1"],
                      referenced_citations: [],
                      missing_citations: ["A1"],
                      orphan_citations: [],
                      linked_ratio: 0,
                      valid: false,
                    },
                  },
                ],
              },
            ],
          },
          x_publish: { posted: false },
          versions: [],
          audit: [],
        }),
      },
    });

    const res = await request(app).get("/health/verbose?probe=false");
    expect(res.status).toBe(200);
    const checks = Array.isArray(res.body?.checks) ? res.body.checks : [];
    const check = checks.find((item: any) => item.id === "sanity.news_converter");
    expect(check).toBeTruthy();
    expect(check.status).toBe("fail");
    expect(String(check.message || "").toLowerCase()).toContain("trace validation failed");
    expect(Boolean(check.details?.trTrace?.valid)).toBe(false);
    expect(Number(check.details?.warningCount || 0)).toBe(1);
  });
});
