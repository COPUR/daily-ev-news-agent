import { describe, expect, it, vi } from "vitest";
import type {
  PipelineExecutionPort,
  PipelineOperationsDispatchRepositoryPort,
} from "../src/services/pipelineOperations/ports.js";
import { PipelineOperationsDispatcher } from "../src/services/pipelineOperations/dispatcher.js";
import type { PipelineOperationCommand } from "../src/services/pipelineOperations/types.js";

const command: PipelineOperationCommand = {
  commandId: "pipeline_cmd_123456",
  operation: "trigger",
  actorId: "operator@example.com",
  clientId: "pipeline-mcp",
  idempotencyKey: "manual-2026-08-22",
  requestHash: "a".repeat(64),
  confirmationHash: "b".repeat(64),
  reason: "Focused source recovery",
  sourceIds: ["507f1f77bcf86cd799439011"],
  originalRunId: null,
  runId: "run-12345678",
  eventId: "pipeline_operation_pipeline_cmd_123456",
  correlationId: "correlation-12345678",
  status: "dispatching",
  active: true,
  acceptedAt: "2026-08-22T00:00:00.000Z",
  updatedAt: "2026-08-22T00:00:01.000Z",
  dispatchAttempts: 1,
  failureCode: null,
};

function repository(next: PipelineOperationCommand | null): PipelineOperationsDispatchRepositoryPort {
  return {
    recoverStaleClaims: vi.fn(async () => 1),
    reconcileRuns: vi.fn(async () => 2),
    claimNext: vi.fn(async () => next),
    markRunning: vi.fn(async () => undefined),
    markDispatchFailed: vi.fn(async () => undefined),
  };
}

describe("PipelineOperationsDispatcher", () => {
  it("reconciles state and starts the claimed run with the immutable source set", async () => {
    const repo = repository(command);
    const execution: PipelineExecutionPort = { startRun: vi.fn(async () => undefined) };
    const dispatcher = new PipelineOperationsDispatcher(repo, execution, { consumerId: "consumer-a" });

    const result = await dispatcher.dispatchOnce();

    expect(result).toMatchObject({ recovered: 1, reconciled: 2, claimed: 1, started: 1, failed: 0 });
    expect(execution.startRun).toHaveBeenCalledWith({ runId: command.runId, sourceIds: command.sourceIds });
    expect(repo.markRunning).toHaveBeenCalledWith(expect.objectContaining({ commandId: command.commandId, consumerId: "consumer-a" }));
  });

  it("backs off a failed dispatch without exposing the underlying error", async () => {
    const repo = repository({ ...command, dispatchAttempts: 2 });
    const execution: PipelineExecutionPort = { startRun: vi.fn(async () => { throw new Error("secret connector failure"); }) };
    const now = () => new Date("2026-08-22T00:00:10.000Z");
    const dispatcher = new PipelineOperationsDispatcher(repo, execution, {
      consumerId: "consumer-a",
      maxAttempts: 3,
      retryBaseMs: 1_000,
      retryMaxMs: 10_000,
    }, now);

    const result = await dispatcher.dispatchOnce();

    expect(result.failed).toBe(1);
    expect(repo.markDispatchFailed).toHaveBeenCalledWith(expect.objectContaining({
      terminal: false,
      failureCode: "pipeline_dispatch_failed",
      retryAt: "2026-08-22T00:00:12.000Z",
    }));
  });

  it("performs no repository work when disabled", async () => {
    const repo = repository(command);
    const execution: PipelineExecutionPort = { startRun: vi.fn(async () => undefined) };
    const dispatcher = new PipelineOperationsDispatcher(repo, execution, { enabled: false });

    expect(await dispatcher.dispatchOnce()).toMatchObject({ skipped: true, reason: "disabled" });
    expect(repo.claimNext).not.toHaveBeenCalled();
  });

  it("does not start execution while the repository reports broker delivery as unclaimable", async () => {
    const repo = repository(null);
    const execution: PipelineExecutionPort = { startRun: vi.fn(async () => undefined) };
    const dispatcher = new PipelineOperationsDispatcher(repo, execution);

    expect(await dispatcher.dispatchOnce()).toMatchObject({ skipped: true, reason: "idle", claimed: 0 });
    expect(execution.startRun).not.toHaveBeenCalled();
  });

  it("reports a safe recurring-cycle failure and keeps scheduling", async () => {
    vi.useFakeTimers();
    try {
      const repo = repository(null);
      vi.mocked(repo.recoverStaleClaims).mockRejectedValue(new Error("mongodb://secret-host"));
      const onError = vi.fn();
      const dispatcher = new PipelineOperationsDispatcher(
        repo,
        { startRun: vi.fn(async () => undefined) },
        { pollIntervalMs: 100, onError },
      );

      dispatcher.start();
      await vi.advanceTimersByTimeAsync(100);

      expect(onError).toHaveBeenCalled();
      expect(repo.recoverStaleClaims).toHaveBeenCalledTimes(2);
      await dispatcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
