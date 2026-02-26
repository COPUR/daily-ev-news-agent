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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-sort-"));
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
  await prisma.articleVariant.deleteMany();
  await prisma.article.deleteMany();
  await prisma.rawItem.deleteMany();
  await prisma.dedupCluster.deleteMany();
  await prisma.pipelineLog.deleteMany();
  await prisma.pipelineRun.deleteMany();
  await prisma.localLlmChatMessage.deleteMany();
  await prisma.localLlmChatSession.deleteMany();
  await prisma.localLlmPromptRun.deleteMany();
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

  // Seed Sources.
  const sourceA = await prisma.source.create({
    data: {
      sourceType: "rss",
      name: "Source A",
      enabled: true,
      priority: 10,
      pollingMinutes: 60,
      tagsJson: JSON.stringify([]),
      configJson: JSON.stringify({ url: "https://example.com/a.rss" }),
      authJson: null,
      lastFetchedAt: new Date("2026-02-12T00:00:00Z"),
    },
  });
  const sourceB = await prisma.source.create({
    data: {
      sourceType: "scrape",
      name: "Source B",
      enabled: true,
      priority: 20,
      pollingMinutes: 60,
      tagsJson: JSON.stringify([]),
      configJson: JSON.stringify({ listUrls: ["https://example.com/news"] }),
      authJson: null,
      lastFetchedAt: new Date("2026-02-14T00:00:00Z"),
    },
  });
  const sourceC = await prisma.source.create({
    data: {
      sourceType: "x",
      name: "Source C",
      enabled: false,
      priority: 5,
      pollingMinutes: 60,
      tagsJson: JSON.stringify([]),
      configJson: JSON.stringify({ handle: "tesla" }),
      authJson: null,
      lastFetchedAt: new Date("2026-02-13T00:00:00Z"),
    },
  });

  // Seed Articles.
  const articleEarlier = await prisma.article.create({
    data: {
      sourceId: sourceA.id,
      title: "Earlier story",
      url: "https://example.com/earlier",
      normalizedUrl: "https://example.com/earlier",
      publishedAt: new Date("2026-02-11T10:00:00Z"),
      summary: "Earlier",
      topic: "EV",
    },
  });
  const articleMiddle = await prisma.article.create({
    data: {
      sourceId: sourceB.id,
      title: "Middle story",
      url: "https://example.com/middle",
      normalizedUrl: "https://example.com/middle",
      publishedAt: new Date("2026-02-12T10:00:00Z"),
      summary: "Middle",
      topic: "BATTERY",
    },
  });
  const articleLatest = await prisma.article.create({
    data: {
      sourceId: sourceC.id,
      title: "Latest story",
      url: "https://example.com/latest",
      normalizedUrl: "https://example.com/latest",
      publishedAt: new Date("2026-02-13T10:00:00Z"),
      summary: "Latest",
      topic: "SDV",
    },
  });

  // Seed Article variants (TR).
  await prisma.articleVariant.createMany({
    data: [
      {
        articleId: articleEarlier.id,
        language: "tr",
        tone: "playful",
        contextLevel: "turkish,standard,automotive,ev",
        title: "Daha erken haber",
        summary: "Earlier story Turkish summary.",
        provider: "mock",
        requestJson: JSON.stringify({ test: true }),
        responseJson: JSON.stringify({ ok: true }),
      },
      {
        articleId: articleMiddle.id,
        language: "tr",
        tone: "playful",
        contextLevel: "turkish,standard,automotive,ev",
        title: "Orta haber",
        summary: "Middle story Turkish summary.",
        provider: "mock",
        requestJson: JSON.stringify({ test: true }),
        responseJson: JSON.stringify({ ok: true }),
      },
      {
        articleId: articleLatest.id,
        language: "tr",
        tone: "playful",
        contextLevel: "turkish,standard,automotive,ev",
        title: "En yeni haber",
        summary: "Latest story Turkish summary.",
        provider: "mock",
        requestJson: JSON.stringify({ test: true }),
        responseJson: JSON.stringify({ ok: true }),
      },
    ],
  });

  // Seed Pipeline runs.
  await prisma.pipelineRun.createMany({
    data: [
      { id: "run-1", trigger: "manual", status: "success", startedAt: new Date("2026-02-10T00:00:00Z") },
      { id: "run-2", trigger: "manual", status: "success", startedAt: new Date("2026-02-11T00:00:00Z") },
      { id: "run-3", trigger: "manual", status: "failed", startedAt: new Date("2026-02-12T00:00:00Z") },
    ],
  });

  // Seed Logs.
  await prisma.pipelineLog.createMany({
    data: [
      { runId: "run-1", ts: new Date("2026-02-10T00:00:01Z"), level: "info", step: "ingestion", message: "Log 1" },
      { runId: "run-1", ts: new Date("2026-02-10T00:00:02Z"), level: "warning", step: "ingestion", message: "Log 2" },
      { runId: "run-1", ts: new Date("2026-02-10T00:00:03Z"), level: "error", step: "ingestion", message: "Log 3" },
    ],
  });

  // Seed Local LLM prompt runs and sessions.
  await prisma.localLlmPromptRun.createMany({
    data: [
      {
        articleId: articleEarlier.id,
        label: "run-early",
        status: "success",
        endpointUrl: "http://localhost:8081/v1",
        model: "local-model",
        userPrompt: "Hello",
        includeArticleContext: false,
        responseText: "OK",
        createdAt: new Date("2026-02-10T01:00:00Z"),
      },
      {
        articleId: articleLatest.id,
        label: "run-late",
        status: "success",
        endpointUrl: "http://localhost:8081/v1",
        model: "local-model",
        userPrompt: "Hello",
        includeArticleContext: false,
        responseText: "OK",
        createdAt: new Date("2026-02-10T02:00:00Z"),
      },
    ],
  });

  const session1 = await prisma.localLlmChatSession.create({
    data: {
      title: "Session 1",
      articleId: articleEarlier.id,
      endpointUrl: "http://localhost:8081/v1",
      model: "local-model",
      systemPrompt: null,
      articleContext: null,
      createdAt: new Date("2026-02-10T00:00:00Z"),
      updatedAt: new Date("2026-02-10T00:00:00Z"),
    },
  });
  const session2 = await prisma.localLlmChatSession.create({
    data: {
      title: "Session 2",
      articleId: articleLatest.id,
      endpointUrl: "http://localhost:8081/v1",
      model: "local-model",
      systemPrompt: null,
      articleContext: null,
      createdAt: new Date("2026-02-11T00:00:00Z"),
      updatedAt: new Date("2026-02-11T00:00:00Z"),
    },
  });

  await prisma.localLlmChatMessage.createMany({
    data: [
      { sessionId: session1.id, role: "user", content: "Hi", createdAt: new Date("2026-02-10T00:00:01Z") },
      { sessionId: session2.id, role: "user", content: "Hi", createdAt: new Date("2026-02-11T00:00:01Z") },
    ],
  });

  // Seed Newsletter documents.
  const docA = {
    id: "doc-a",
    post_date: "2026-02-11",
    daily_post_id: 1,
    pipeline_run_id: "run-1",
    status: "draft",
    created_at: "2026-02-11T00:00:00.000Z",
    updated_at: "2026-02-11T01:00:00.000Z",
    newsletter: { newsletter_id: "newsletter-2026-02-11", news_collections: [] },
    versions: [],
    audit: [],
  };
  const docB = {
    id: "doc-b",
    post_date: "2026-02-12",
    daily_post_id: 2,
    pipeline_run_id: "run-2",
    status: "draft",
    created_at: "2026-02-12T00:00:00.000Z",
    updated_at: "2026-02-12T02:00:00.000Z",
    newsletter: { newsletter_id: "newsletter-2026-02-12", news_collections: [] },
    versions: [
      {
        version_id: "v-1",
        at: "2026-02-12T03:00:00.000Z",
        collection_id: "collection-2026-02-12",
        language: "en",
        headline: "Draft",
        content_markdown: "# Draft",
        content_text: "Draft",
        tone: "neutral",
        context_level: "standard",
        post_status: "draft",
        action: "pipeline_draft",
        actor: "system",
        note: "seeded",
      },
      {
        version_id: "v-2",
        at: "2026-02-12T04:00:00.000Z",
        collection_id: "collection-2026-02-12",
        language: "en",
        headline: "Draft2",
        content_markdown: "# Draft2",
        content_text: "Draft2",
        tone: "neutral",
        context_level: "standard",
        post_status: "draft",
        action: "chat_refine",
        actor: "user",
        note: "seeded2",
      },
    ],
    audit: [],
  };
  await prisma.newsletterDocumentRecord.createMany({
    data: [
      {
        id: docA.id,
        postDate: docA.post_date,
        dailyPostId: docA.daily_post_id,
        pipelineRunId: docA.pipeline_run_id,
        status: "draft",
        documentJson: JSON.stringify(docA),
        createdAt: new Date("2026-02-11T00:00:00Z"),
        updatedAt: new Date("2026-02-12T10:00:00Z"),
      },
      {
        id: docB.id,
        postDate: docB.post_date,
        dailyPostId: docB.daily_post_id,
        pipelineRunId: docB.pipeline_run_id,
        status: "draft",
        documentJson: JSON.stringify(docB),
        createdAt: new Date("2026-02-12T00:00:00Z"),
        updatedAt: new Date("2026-02-11T10:00:00Z"),
      },
    ],
  });
}, 20_000);

afterAll(async () => {
  try {
    await prisma?.$disconnect();
  } finally {
    if (ctx?.tmpDir) fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
  }
}, 20_000);

describe("Backend sorting & pagination (native)", () => {
  it("applies effective lookback window by default on articles endpoint", async () => {
    const res = await request(app).get("/articles/page?limit=10&offset=0");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(0);
    expect(res.body.items).toHaveLength(0);
    expect(res.body.effectiveWindowUtc).toBeTruthy();
  });

  it("sorts articles by publishedAt ascending and paginates by limit/offset", async () => {
    const res = await request(app).get("/articles/page?limit=3&offset=0&sortBy=publishedAt&sortDir=asc&includeAllDates=true");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(3);
    expect(res.body.items).toHaveLength(3);
    expect(res.body.items[0].title).toBe("Earlier story");
    expect(res.body.items[2].title).toBe("Latest story");

    const page2 = await request(app).get("/articles/page?limit=1&offset=1&sortBy=publishedAt&sortDir=asc&includeAllDates=true");
    expect(page2.status).toBe(200);
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.items[0].title).toBe("Middle story");
  });

  it("hides duplicate-status rows when hideDuplicates=true", async () => {
    const sourceA = await prisma.source.findUnique({ where: { name: "Source A" }, select: { id: true } });
    expect(sourceA?.id).toBeTruthy();
    const duplicate = await prisma.article.create({
      data: {
        sourceId: Number(sourceA!.id),
        title: "Earlier story duplicate",
        url: "https://example.com/earlier?utm_source=test",
        normalizedUrl: "https://example.com/earlier",
        publishedAt: new Date("2026-02-11T10:30:00Z"),
        summary: "Earlier duplicate",
        topic: "EV",
        status: "duplicate",
      },
    });

    try {
      const allRows = await request(app).get("/articles/page?limit=10&offset=0&sortBy=publishedAt&sortDir=asc&includeAllDates=true");
      expect(allRows.status).toBe(200);
      expect(allRows.body.items.some((item: any) => Number(item.id) === duplicate.id)).toBe(true);

      const filtered = await request(app).get(
        "/articles/page?limit=10&offset=0&sortBy=publishedAt&sortDir=asc&includeAllDates=true&hideDuplicates=true",
      );
      expect(filtered.status).toBe(200);
      expect(filtered.body.items.some((item: any) => Number(item.id) === duplicate.id)).toBe(false);
      expect(filtered.body.total).toBe(allRows.body.total - 1);
    } finally {
      await prisma.article.delete({ where: { id: duplicate.id } });
    }
  });

  it("sorts sources by lastFetchedAt descending", async () => {
    const res = await request(app).get("/sources/page?limit=10&offset=0&sortBy=lastFetchedAt&sortDir=desc");
    expect(res.status).toBe(200);
    const names = res.body.items.map((row: any) => row.name);
    expect(names).toEqual(["Source B", "Source C", "Source A"]);
  });

  it("sorts pipeline runs by startedAt ascending", async () => {
    const res = await request(app).get("/pipeline/runs/page?limit=10&offset=0&sortBy=startedAt&sortDir=asc");
    expect(res.status).toBe(200);
    const ids = res.body.items.map((row: any) => row.id);
    expect(ids).toEqual(["run-1", "run-2", "run-3"]);
  });

  it("sorts system logs by ts descending and paginates", async () => {
    const res = await request(app).get("/system/logs/page?limit=2&offset=0&sortBy=ts&sortDir=desc");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(3);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items[0].message).toBe("Log 3");
    expect(res.body.items[1].message).toBe("Log 2");

    const next = await request(app).get("/system/logs/page?limit=2&offset=2&sortBy=ts&sortDir=desc");
    expect(next.status).toBe(200);
    expect(next.body.items).toHaveLength(1);
    expect(next.body.items[0].message).toBe("Log 1");
  });

  it("sorts newsletter documents by post_date descending", async () => {
    const res = await request(app).get("/newsletter/documents/page?limit=10&offset=0&sortBy=post_date&sortDir=desc");
    expect(res.status).toBe(200);
    const ids = res.body.items.map((row: any) => row.id);
    expect(ids).toEqual(["doc-b", "doc-a"]);
  });

  it("sorts newsletter documents by updated_at descending (DB timestamp)", async () => {
    const res = await request(app).get("/newsletter/documents/page?limit=10&offset=0&sortBy=updated_at&sortDir=desc");
    expect(res.status).toBe(200);
    // doc-a has the later DB updatedAt (2026-02-12), even though its JSON updated_at may be older.
    const ids = res.body.items.map((row: any) => row.id);
    expect(ids).toEqual(["doc-a", "doc-b"]);
    expect(res.body.items[0].updated_at).toContain("2026-02-12");
  });

  it("sorts article variants by articlePublishedAt descending", async () => {
    const res = await request(app).get(
      "/article-variants/page?limit=10&offset=0&language=tr&sortBy=articlePublishedAt&sortDir=desc",
    );
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(3);
    const titles = res.body.items.map((row: any) => row.title);
    expect(titles).toEqual(["En yeni haber", "Orta haber", "Daha erken haber"]);
  });

  it("sorts local LLM prompt runs by createdAt ascending", async () => {
    const res = await request(app).get("/local-llm/runs/page?limit=10&offset=0&sortBy=createdAt&sortDir=asc");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    const labels = res.body.items.map((row: any) => row.label);
    expect(labels).toEqual(["run-early", "run-late"]);
  });

  it("sorts local LLM sessions by createdAt ascending", async () => {
    const res = await request(app).get("/local-llm/sessions/page?limit=10&offset=0&sortBy=createdAt&sortDir=asc");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    const titles = res.body.items.map((row: any) => row.title);
    expect(titles).toEqual(["Session 1", "Session 2"]);
  });

  it("sorts pipeline run logs by ts ascending and paginates", async () => {
    const res = await request(app).get("/pipeline/runs/run-1/logs/page?limit=2&offset=0&sortDir=asc");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(3);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items[0].message).toBe("Log 1");
    expect(res.body.items[1].message).toBe("Log 2");

    const next = await request(app).get("/pipeline/runs/run-1/logs/page?limit=2&offset=2&sortDir=asc");
    expect(next.status).toBe(200);
    expect(next.body.items).toHaveLength(1);
    expect(next.body.items[0].message).toBe("Log 3");
  });

  it("sorts newsletter versions by at ascending and paginates", async () => {
    const res = await request(app).get("/newsletter/documents/doc-b/versions?limit=1&offset=0&sortDir=asc");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].version_id).toBe("v-1");

    const next = await request(app).get("/newsletter/documents/doc-b/versions?limit=1&offset=1&sortDir=asc");
    expect(next.status).toBe(200);
    expect(next.body.items).toHaveLength(1);
    expect(next.body.items[0].version_id).toBe("v-2");
  });
});
