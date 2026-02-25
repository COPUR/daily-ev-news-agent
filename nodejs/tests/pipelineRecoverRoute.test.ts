import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RunStatus } from "@prisma/client";

type TestContext = {
  tmpDir: string;
  dbPath: string;
  newsletterPath: string;
};

function createTempContext(): TestContext {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-agent-recover-"));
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
  process.env.REQUEST_RATE_LIMIT_SECONDS = "0";
  process.env.REQUEST_TIMEOUT_SECONDS = "5";

  vi.resetModules();

  prisma = (await import("../src/db/client.js")).prisma;
  await prisma.$connect();
  await clearDb();

  const router = (await import("../src/routes/api.js")).createApiRouter();
  app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use(router);

  await prisma.pipelineRun.create({
    data: {
      id: "run-failed-1",
      trigger: "manual",
      status: "failed",
      startedAt: new Date("2026-02-25T00:00:00Z"),
      finishedAt: new Date("2026-02-25T00:01:00Z"),
      summaryJson: JSON.stringify({ error: "upstream failed" }),
      errorsCount: 1,
    },
  });

  await prisma.pipelineRun.create({
    data: {
      id: "run-success-1",
      trigger: "manual",
      status: "success",
      startedAt: new Date("2026-02-25T01:00:00Z"),
      finishedAt: new Date("2026-02-25T01:01:00Z"),
      summaryJson: JSON.stringify({ ok: true }),
      errorsCount: 0,
    },
  });
});

afterAll(async () => {
  try {
    await prisma?.$disconnect();
  } finally {
    if (ctx?.tmpDir) fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
  }
});

describe("POST /pipeline/runs/:runId/recover", () => {
  it("returns 400 when run id does not exist", async () => {
    const res = await request(app).post("/pipeline/runs/does-not-exist/recover").send({});
    expect(res.status).toBe(400);
    expect(String(res.body?.code || "")).toBe("pipeline_run_not_found");
  });

  it("returns 409 when run is not failed", async () => {
    const res = await request(app).post("/pipeline/runs/run-success-1/recover").send({});
    expect(res.status).toBe(409);
    expect(String(res.body?.code || "")).toBe("pipeline_run_not_failed");
  });

  it("creates a new recovery run for a failed run and links summary metadata", async () => {
    const res = await request(app).post("/pipeline/runs/run-failed-1/recover").send({ forcePost: false });
    expect(res.status).toBe(200);
    expect(String(res.body?.recoveredFromRunId || "")).toBe("run-failed-1");
    expect(String(res.body?.run?.runId || "")).toBeTruthy();
    expect(String(res.body?.run?.runId || "")).not.toBe("run-failed-1");
    expect(String(res.body?.run?.status || "")).toBe("success");

    const original = await prisma.pipelineRun.findUnique({ where: { id: "run-failed-1" } });
    expect(original).not.toBeNull();
    expect(original.status).toBe(RunStatus.failed);
    const summary = JSON.parse(String(original.summaryJson || "{}"));
    expect(String(summary?.recovery?.recoveredByRunId || "")).toBe(String(res.body.run.runId));
    expect(String(summary?.recovery?.recoveryReason || "")).toBe("manual_recover_endpoint");
  });
});
