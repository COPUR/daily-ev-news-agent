import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
  run: {
    _id: "run-trace-1",
    trigger: "api",
    status: "success",
    startedAt: new Date("2026-08-08T09:00:00.000Z"),
    finishedAt: new Date("2026-08-08T09:01:00.000Z"),
    correlationId: "run-trace-1",
  },
  logs: [{
    _id: "log-1",
    runId: "run-trace-1",
    ts: new Date("2026-08-08T09:00:10.000Z"),
    level: "info",
    step: "ingestion",
    message: "Ingestion completed",
    payload: { accepted: 2 },
  }],
  aiRuns: [{
    id: "ai-1",
    pipelineRunId: "run-trace-1",
    taskId: "scraper.diagnostics.v1",
    status: "completed",
    inputPreview: "secret-input-preview",
    outputPreview: "secret-output-preview",
  }],
}));

function findChain(rows: unknown[]) {
  const chain: any = {
    sort: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    select: vi.fn(() => chain),
    lean: vi.fn(async () => rows),
  };
  return chain;
}

vi.mock("../src/infrastructure/mongodb/models.js", () => ({
  PipelineRunModel: {
    findById: vi.fn(() => ({ lean: vi.fn(async () => fixtures.run) })),
  },
  PipelineLogModel: { find: vi.fn(() => findChain(fixtures.logs)) },
  AiHarnessRunModel: { find: vi.fn(() => findChain(fixtures.aiRuns)) },
  ArticleModel: {},
  DailyPostModel: {},
}));

vi.mock("../src/services/pipeline.js", () => ({
  runPipeline: vi.fn(),
  startPipelineRunAsync: vi.fn(),
}));
vi.mock("../src/infrastructure/pipeline/pipelinePreflightAdapter.js", () => ({ inspectPipelinePreflight: vi.fn() }));
vi.mock("../src/services/internalAuthBoundary.js", () => ({ internalAuthBoundary: vi.fn() }));
vi.mock("../src/services/pipelineOperations/index.js", async () => {
  const service = await import("../src/services/pipelineOperations/service.js");
  return {
    PipelineOperationError: service.PipelineOperationError,
    PipelineOperationsService: service.PipelineOperationsService,
    pipelineOperationsService: vi.fn(() => ({})),
  };
});
vi.mock("../src/services/newsletter/index.js", () => ({ newsletterService: vi.fn() }));

describe("pipeline trace route", () => {
  it("returns redacted trace evidence without harness previews", async () => {
    const { createPipelineRouter } = await import("../src/routes/pipeline.js");
    const app = express();
    app.use(express.json());
    app.use(createPipelineRouter());

    const response = await request(app).get("/pipeline/runs/run-trace-1/trace");
    expect(response.status).toBe(200);
    expect(response.body.run).toMatchObject({ id: "run-trace-1", correlationId: "run-trace-1" });
    expect(response.body.stages[0]).toMatchObject({ id: "ingestion", status: "completed" });
    expect(JSON.stringify(response.body)).not.toContain("secret-input-preview");
    expect(JSON.stringify(response.body)).not.toContain("secret-output-preview");
  });
});
