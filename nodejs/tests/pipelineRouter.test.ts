import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PipelineOperationError } from "../src/services/pipelineOperations/service.js";
import { createPipelineRouter } from "../src/routes/pipeline.js";

vi.mock("../src/infrastructure/mongodb/models.js", () => ({
  AiHarnessRunModel: {},
  ArticleModel: {},
  DailyPostModel: {},
  PipelineLogModel: {},
  PipelineRunModel: {},
}));
vi.mock("../src/infrastructure/pipeline/pipelinePreflightAdapter.js", () => ({ inspectPipelinePreflight: vi.fn() }));
vi.mock("../src/services/newsletter/index.js", () => ({ newsletterService: vi.fn() }));
vi.mock("../src/services/internalAuthBoundary.js", () => ({ internalAuthBoundary: vi.fn() }));
vi.mock("../src/services/pipelineOperations/index.js", async () => {
  const service = await import("../src/services/pipelineOperations/service.js");
  return {
    PipelineOperationError: service.PipelineOperationError,
    PipelineOperationsService: service.PipelineOperationsService,
    pipelineOperationsService: vi.fn(),
  };
});

const readyPreflight = {
  ready: true,
  checkedAt: "2026-08-11T06:00:00.000Z",
  checks: [{ id: "database.mongodb", label: "MongoDB", status: "ready", required: true, detail: "ready" }],
  blockers: [],
  warnings: [],
};

const operator = {
  actorId: "operator-1",
  clientId: "dashboard-client",
  scopes: ["pipeline:execute"],
  tokenId: "token-1",
  expiresAt: "2026-08-11T07:00:00.000Z",
};

describe("pipeline router", () => {
  const inspectPreflight = vi.fn();
  const authorizePipelineOperator = vi.fn();
  const pipelineOperations = {
    preview: vi.fn(),
    prepareMutation: vi.fn(),
    accept: vi.fn(),
    status: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    inspectPreflight.mockResolvedValue(readyPreflight);
    authorizePipelineOperator.mockResolvedValue(operator);
    pipelineOperations.preview.mockResolvedValue({ ready: true, operation: "trigger", sourceCount: 1 });
    pipelineOperations.prepareMutation.mockResolvedValue({
      preview: { ready: true, operation: "trigger", sourceIds: ["source-a"], sourceCount: 1 },
      requestHash: "a".repeat(64),
      confirmationPhrase: `RUN_PIPELINE|trigger|dashboard-run-123|${"a".repeat(64)}`,
    });
    pipelineOperations.accept.mockResolvedValue({
      commandId: "command-accepted",
      operation: "trigger",
      status: "accepted",
      runId: "run-accepted",
      sourceCount: 1,
      originalRunId: null,
      correlationId: "correlation-1",
      acceptedAt: "2026-08-11T06:00:00.000Z",
      idempotentReplay: false,
    });
    pipelineOperations.status.mockResolvedValue({ commandId: "command-accepted", status: "running" });
  });

  function app() {
    const instance = express();
    instance.use(express.json());
    instance.use(createPipelineRouter({
      inspectPreflight,
      pipelineOperations: pipelineOperations as any,
      authorizePipelineOperator,
    }));
    return instance;
  }

  it("returns the full pipeline cross-check list", async () => {
    const response = await request(app()).get("/pipeline/preflight");

    expect(response.status).toBe(200);
    expect(response.body).toEqual(readyPreflight);
  });

  it("prepares a bounded command through the governed application service", async () => {
    const response = await request(app()).post("/pipeline/operations/prepare").send({
      operation: "trigger",
      sourceIds: ["source-a"],
      idempotencyKey: "dashboard-run-123",
      reason: "Operator requested ingestion",
    });

    expect(response.status).toBe(200);
    expect(response.body.confirmationPhrase).toMatch(/^RUN_PIPELINE\|trigger\|/);
    expect(response.body.preflight.ready).toBe(true);
    expect(pipelineOperations.prepareMutation).toHaveBeenCalledWith(operator, {
      operation: "trigger",
      sourceIds: ["source-a"],
      originalRunId: undefined,
      idempotencyKey: "dashboard-run-123",
      reason: "Operator requested ingestion",
    });
  });

  it("routes the legacy async path through exact-confirmation acceptance", async () => {
    const confirmation = `RUN_PIPELINE|trigger|dashboard-run-123|${"a".repeat(64)}`;
    const response = await request(app()).post("/pipeline/run/async").send({
      sourceIds: ["source-a"],
      idempotencyKey: "dashboard-run-123",
      reason: "Operator requested ingestion",
      confirmation,
    });

    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ status: "accepted", runId: "run-accepted", generatedPostId: null });
    expect(response.body.preflight.ready).toBe(true);
    expect(pipelineOperations.accept).toHaveBeenCalledWith(operator, {
      operation: "trigger",
      sourceIds: ["source-a"],
      originalRunId: undefined,
      idempotencyKey: "dashboard-run-123",
      reason: "Operator requested ingestion",
    }, confirmation);
  });

  it("rejects legacy force-publish and output-language overrides", async () => {
    const response = await request(app()).post("/pipeline/run/async").send({
      forcePost: true,
      outputLanguage: "tr",
      idempotencyKey: "dashboard-run-123",
      reason: "Operator requested ingestion",
      confirmation: "forged",
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: "pipeline_input_invalid" });
    expect(response.body.detail).toContain("forcePost");
    expect(response.body.detail).toContain("outputLanguage");
    expect(pipelineOperations.accept).not.toHaveBeenCalled();
  });

  it("does not accept when a required preflight check is blocked", async () => {
    inspectPreflight.mockResolvedValue({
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
    expect(authorizePipelineOperator).toHaveBeenCalledTimes(1);
    expect(pipelineOperations.accept).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated mutations before running an expensive preflight", async () => {
    const authError = Object.assign(new Error("Bearer token is required"), {
      statusCode: 401,
      code: "auth_required",
    });
    authorizePipelineOperator.mockRejectedValue(authError);

    const response = await request(app()).post("/pipeline/run/async").send({});

    expect(response.status).toBe(401);
    expect(inspectPreflight).not.toHaveBeenCalled();
    expect(pipelineOperations.accept).not.toHaveBeenCalled();
  });

  it("preserves governed confirmation failures and never starts work directly", async () => {
    pipelineOperations.accept.mockRejectedValue(new PipelineOperationError(
      "pipeline_confirmation_mismatch",
      "Action-time pipeline confirmation did not match.",
    ));

    const response = await request(app()).post("/pipeline/run").send({
      idempotencyKey: "dashboard-run-123",
      reason: "Operator requested ingestion",
      confirmation: "wrong",
    });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      code: "pipeline_confirmation_mismatch",
      detail: "Action-time pipeline confirmation did not match.",
    });
  });

  it("derives retry sources from the persisted failed run", async () => {
    const response = await request(app()).post("/pipeline/runs/failed-run-123/recover").send({
      idempotencyKey: "dashboard-retry-123",
      reason: "Retry failed sources only",
      confirmation: "RUN_PIPELINE|retry_failed_sources|...",
    });

    expect(response.status).toBe(202);
    expect(pipelineOperations.accept).toHaveBeenCalledWith(operator, expect.objectContaining({
      operation: "retry_failed_sources",
      originalRunId: "failed-run-123",
      sourceIds: undefined,
    }), "RUN_PIPELINE|retry_failed_sources|...");
  });

  it("requires an authorized operator before exposing command status", async () => {
    const authError = Object.assign(new Error("Bearer token is required"), {
      statusCode: 401,
      code: "auth_required",
    });
    authorizePipelineOperator.mockRejectedValue(authError);

    const response = await request(app()).get("/pipeline/operations/command-accepted/status");

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ code: "auth_required", detail: "Bearer token is required" });
    expect(pipelineOperations.status).not.toHaveBeenCalled();
  });
});
