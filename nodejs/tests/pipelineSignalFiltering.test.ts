import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeAll, afterAll, vi } from "vitest";
import { SourceType } from "@prisma/client";
import { parseJson } from "../src/utils/json.js";

vi.mock("../src/services/connectors/rss.js", () => ({
  fetchRss: vi.fn(async () => ({
    records: [
      {
        externalId: "signal-accept",
        title: "Agentic security rollout for long-horizon tasks",
        url: "https://example.com/agentic-security",
        publishedAt: new Date(),
        summary: "OpenAI agentic security controls and long horizon planning update.",
        payload: { from: "rss-mock" },
      },
      {
        externalId: "signal-reject",
        title: "Rumor: sponsored teaser about agents",
        url: "https://example.com/rumor-teaser",
        publishedAt: new Date(),
        summary: "Rumor content that should be excluded.",
        payload: { from: "rss-mock" },
      },
      {
        externalId: "missing-date",
        title: "Undated archive index page",
        url: "https://example.com/archive/page-2",
        summary: "No publish date should be skipped at ingestion.",
        payload: { from: "rss-mock" },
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
};

function createTempContext(): TestContext {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-signal-filter-"));
  const dbPath = path.join(tmpDir, "test.db");
  const newsletterPath = path.join(tmpDir, "newsletter_documents.json");

  const fixtureDb = path.resolve(process.cwd(), "tests", "fixtures", "ev_news_schema.db");
  fs.copyFileSync(fixtureDb, dbPath);
  fs.writeFileSync(newsletterPath, "[]\n", "utf-8");

  return { tmpDir, dbPath, newsletterPath };
}

let ctx: TestContext;
let prisma: any;
let runPipeline: any;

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
  process.env.REQUEST_RATE_LIMIT_SECONDS = "0";
  process.env.LLM_PROVIDER = "none";

  vi.resetModules();
  prisma = (await import("../src/db/client.js")).prisma;
  runPipeline = (await import("../src/services/pipeline.js")).runPipeline;

  await prisma.$connect();
  await clearDb();

  await prisma.source.create({
    data: {
      sourceType: SourceType.rss,
      name: "Signal Filter RSS",
      enabled: true,
      priority: 10,
      pollingMinutes: 0,
      tagsJson: JSON.stringify(["AI", "AV"]),
      configJson: JSON.stringify({
        url: "https://example.com/feed.xml",
        includeKeywords: ["agentic", "security"],
        excludeKeywords: ["rumor"],
        termPacks: ["openai_agentic_security", "openai_long_horizon_tasks"],
        minSignalScore: 2.5,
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

describe("pipeline ingestion signal filtering", () => {
  it("keeps raw items but marks low-signal articles as ignored with skip reason", async () => {
    const run = await runPipeline({ forcePost: true });
    expect(run.status).toBe("success");

    const rawCount = await prisma.rawItem.count();
    expect(rawCount).toBe(2);

    const rows = await prisma.article.findMany({ orderBy: { id: "asc" } });
    expect(rows.length).toBe(2);

    const accepted = rows.find((row: any) => row.status !== "ignored");
    const rejected = rows.find((row: any) => row.status === "ignored");
    expect(accepted).toBeTruthy();
    expect(rejected).toBeTruthy();
    expect(rejected.is2026Trend).toBe(false);

    const rejectedFacts = parseJson<Record<string, any>>(rejected.extractedFactsJson, {});
    expect(String(rejectedFacts?.ingestion?.skip_reason || "")).toContain("exclude_keyword");

    const ingestLog = await prisma.pipelineLog.findFirst({
      where: { runId: run.runId, step: "ingestion", message: { startsWith: "Source ingested" } },
      orderBy: { id: "desc" },
    });
    const payload = parseJson<Record<string, any>>(ingestLog?.payloadJson, {});
    expect(payload.signalAcceptedCount).toBe(1);
    expect(payload.signalRejectedCount).toBe(1);
    expect(payload.skippedMissingPublishedAt).toBe(1);
  });
});
