import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPipelineRouter } from "../src/routes/pipeline.js";

const readyPreflight = {
  ready: true,
  checkedAt: "2026-08-11T06:00:00.000Z",
  checks: [{ id: "database.mongodb", label: "MongoDB", status: "ready", required: true, detail: "ready" }],
  blockers: [],
  warnings: [],
};

describe("pipeline router", () => {
  const runPipelineMock = vi.fn();
  const startPipelineRunAsyncMock = vi.fn();
  const inspectPreflightMock = vi.fn();

  beforeEach(() => {
    runPipelineMock.mockReset();
    runPipelineMock.mockResolvedValue({ runId: "ignored", status: "success" });
    startPipelineRunAsyncMock.mockReset();
    startPipelineRunAsyncMock.mockResolvedValue({
      runId: "run-accepted",
      status: "running",
      itemsIngested: 0,
      itemsNormalized: 0,
      duplicatesCount: 0,
      selectedCount: 0,
      errorsCount: 0,
    });
    inspectPreflightMock.mockReset();
    inspectPreflightMock.mockResolvedValue(readyPreflight);
  });

  function app() {
    const instance = express();
    instance.use(express.json());
    instance.use(createPipelineRouter({
      inspectPreflight: inspectPreflightMock,
      runPipeline: runPipelineMock,
      startPipelineRunAsync: startPipelineRunAsyncMock,
    }));
    return instance;
  }

  it("returns the full pipeline cross-check list", async () => {
    const response = await request(app()).get("/pipeline/preflight");

    expect(response.status).toBe(200);
    expect(response.body).toEqual(readyPreflight);
  });

  it("dispatches async pipeline run and returns running envelope", async () => {
    const response = await request(app()).post("/pipeline/run/async").send({
      forcePost: true,
      outputLanguage: "tr",
    });

    expect(response.status).toBe(202);
    expect(response.body.status).toBe("running");
    expect(response.body.runId).toBe("run-accepted");
    expect(response.body.preflight.ready).toBe(true);

    expect(startPipelineRunAsyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        respectPolling: false,
        forcePost: true,
        outputLanguage: "tr",
      }),
    );
  });

  it("does not dispatch when a required preflight check is blocked", async () => {
    inspectPreflightMock.mockResolvedValue({
      ...readyPreflight,
      ready: false,
      checks: [{ id: "pipeline.active_run", label: "Active pipeline", status: "blocked", required: true, detail: "run-active" }],
      blockers: [{ id: "pipeline.active_run", detail: "run-active" }],
    });

    const response = await request(app()).post("/pipeline/run/async").send({});

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      code: "pipeline_preflight_blocked",
      preflight: { ready: false },
    });
    expect(startPipelineRunAsyncMock).not.toHaveBeenCalled();
  });

  it("returns dispatch exceptions with a stable code and preflight evidence", async () => {
    startPipelineRunAsyncMock.mockRejectedValue(new Error("Mongo insert acknowledgement failed"));

    const response = await request(app()).post("/pipeline/run/async").send({});

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      code: "pipeline_dispatch_failed",
      detail: expect.stringContaining("Mongo insert acknowledgement failed"),
      preflight: { ready: true },
    });
  });
});
