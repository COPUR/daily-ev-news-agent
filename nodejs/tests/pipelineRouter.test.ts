import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPipelineRouter } from "../src/routes/pipeline.js";

const { runPipelineMock } = vi.hoisted(() => ({
  runPipelineMock: vi.fn(),
}));

vi.mock("../src/services/pipeline.js", () => ({
  runPipeline: runPipelineMock,
}));

describe("pipeline router", () => {
  beforeEach(() => {
    runPipelineMock.mockReset();
    runPipelineMock.mockResolvedValue({ runId: "ignored", status: "success" });
  });

  it("dispatches async pipeline run and returns running envelope", async () => {
    const app = express();
    app.use(express.json());
    app.use(createPipelineRouter());

    const response = await request(app).post("/pipeline/run/async").send({
      forcePost: true,
      outputLanguage: "tr",
    });

    expect(response.status).toBe(200);
    expect(response.body.status).toBe("running");
    expect(typeof response.body.runId).toBe("string");
    expect(response.body.runId.length).toBeGreaterThan(0);

    expect(runPipelineMock).toHaveBeenCalledWith(
      expect.objectContaining({
        respectPolling: false,
        forcePost: true,
        outputLanguage: "tr",
        runId: response.body.runId,
      }),
    );
  });
});
