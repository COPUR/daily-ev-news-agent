import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SourceType } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../src/services/connectors/rss.js", () => ({
  fetchRss: vi.fn(async () => ({
    records: [
      {
        externalId: "ingest-event-new",
        title: "Battery chemistry update from source",
        url: "https://example.com/news/battery-chemistry",
        publishedAt: new Date(),
        summary: "A fresh item inside the ingestion window.",
        payload: { channel: "rss" },
      },
      {
        externalId: "ingest-event-old",
        title: "Old archived post",
        url: "https://example.com/news/old-archive",
        publishedAt: new Date(Date.now() - 9 * 24 * 60 * 60 * 1000),
        summary: "Should be skipped by effective date window.",
        payload: { channel: "rss" },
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

vi.mock("../src/services/extraction.js", async () => {
  const actual = await vi.importActual<any>("../src/services/extraction.js");
  return {
    ...actual,
    extractFullTextFromUrl: vi.fn(async (url: string) => ({
      text: `full text for ${url}`,
      language: "en",
      blocked: false,
      blockedReason: null,
      finalUrl: url,
    })),
  };
});

type TestContext = {
  tmpDir: string;
  dbPath: string;
  newsletterPath: string;
  eventingPath: string;
};

function createTempContext(): TestContext {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-ingestion-events-"));
  const dbPath = path.join(tmpDir, "test.db");
  const newsletterPath = path.join(tmpDir, "newsletter_documents.json");
  const eventingPath = path.join(tmpDir, "eventing_engine.json");

  const fixtureDb = path.resolve(process.cwd(), "tests", "fixtures", "ev_news_schema.db");
  fs.copyFileSync(fixtureDb, dbPath);
  fs.writeFileSync(newsletterPath, "[]\n", "utf-8");
  fs.writeFileSync(eventingPath, "", "utf-8");

  return { tmpDir, dbPath, newsletterPath, eventingPath };
}

let ctx: TestContext;
let prisma: any;
let runPipeline: any;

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
  process.env.EVENTING_NOSQL_PATH = ctx.eventingPath;
  process.env.EVENT_OUTBOX_ENABLED = "true";
  process.env.EVENT_OUTBOX_STRICT = "true";
  process.env.EVENT_OUTBOX_DISPATCHER_ENABLED = "false";
  process.env.LLM_PROVIDER = "none";
  process.env.REQUEST_RATE_LIMIT_SECONDS = "0";
  process.env.REQUEST_TIMEOUT_SECONDS = "5";

  vi.resetModules();

  prisma = (await import("../src/db/client.js")).prisma;
  runPipeline = (await import("../src/services/pipeline.js")).runPipeline;

  await prisma.$connect();
  await clearDb();

  await prisma.source.create({
    data: {
      sourceType: SourceType.rss,
      name: "RSS Ingestion Events",
      enabled: true,
      priority: 10,
      pollingMinutes: 0,
      tagsJson: JSON.stringify(["battery", "ev"]),
      configJson: JSON.stringify({
        url: "https://example.com/feed.xml",
      }),
      authJson: null,
    },
  });
}, 20_000);

afterAll(async () => {
  try {
    await prisma?.$disconnect();
  } finally {
    if (ctx?.tmpDir) fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
  }
}, 20_000);

describe("ingestion lifecycle event contracts", () => {
  it("emits news.raw.ingested and ingestion.completed with versioned envelope + payload", async () => {
    const run = await runPipeline({ forcePost: false, respectPolling: false });
    expect(run.status).toBe("success");

    const outboxDb = JSON.parse(fs.readFileSync(ctx.eventingPath, "utf-8"));
    const outboxEvents = Array.isArray(outboxDb?.collections?.outboxEvents)
      ? outboxDb.collections.outboxEvents
      : [];

    const rawEvents = outboxEvents.filter((item: any) => item.topic === "news.raw.ingested");
    const completedEvents = outboxEvents.filter((item: any) => item.topic === "ingestion.completed");

    expect(rawEvents.length).toBe(1);
    expect(completedEvents.length).toBe(1);

    const raw = rawEvents[0];
    expect(raw.version).toBe(1);
    expect(raw.aggregateId).toBe(run.runId);
    expect(raw.correlationId).toBe(run.runId);
    expect(String(raw.eventId || "")).toContain("ingest_");
    expect(String(raw.source || "")).toBe("pipeline.ingestion");
    expect(raw.payload?.contractVersion).toBe(1);
    expect(raw.payload?.runId).toBe(run.runId);
    expect(typeof raw.payload?.rawItem?.id).toBe("number");
    expect(raw.payload?.source?.sourceType).toBe("rss");

    const completed = completedEvents[0];
    expect(completed.version).toBe(1);
    expect(completed.aggregateId).toBe(run.runId);
    expect(completed.correlationId).toBe(run.runId);
    expect(completed.payload?.contractVersion).toBe(1);
    expect(completed.payload?.runId).toBe(run.runId);
    expect(completed.payload?.itemsIngested).toBe(1);
    expect(Array.isArray(completed.payload?.sourceStats)).toBe(true);
    expect(completed.payload?.sourceStats?.[0]?.sourceId).toBeGreaterThan(0);
  });
});
