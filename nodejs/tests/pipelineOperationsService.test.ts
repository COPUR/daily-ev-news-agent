import { describe, expect, it, vi } from "vitest";
import type { PipelineOperationsRepositoryPort } from "../src/services/pipelineOperations/ports.js";
import { PipelineOperationError, PipelineOperationsService } from "../src/services/pipelineOperations/service.js";
import { PIPELINE_OPERATION_SCOPE, type PipelineOperationCommand, type PipelineOperator } from "../src/services/pipelineOperations/types.js";

const operator: PipelineOperator = {
  actorId: "operator:alice",
  clientId: "mcp:local",
  scopes: [PIPELINE_OPERATION_SCOPE],
  tokenId: "token-1",
  expiresAt: "2026-08-22T13:00:00.000Z",
};

function repository(): PipelineOperationsRepositoryPort {
  const commands = new Map<string, PipelineOperationCommand>();
  return {
    listEnabledSources: vi.fn(async (ids) => (ids?.length ? ids : ["source-a", "source-b"]).map((id) => ({ id, name: id, sourceType: "rss" }))),
    findRun: vi.fn(async (runId) => runId === "failed-run" ? {
      runId,
      status: "partial" as const,
      startedAt: "2026-08-22T10:00:00.000Z",
      finishedAt: "2026-08-22T10:02:00.000Z",
      stage: "ingestion",
      traceId: "trace-failed-run",
      counts: { itemsIngested: 1, itemsNormalized: 1, duplicates: 0, errors: 1 },
      sourceOutcomes: [
        { sourceId: "source-a", errorsCount: 0, skipped: false, outcome: "success" },
        { sourceId: "source-b", errorsCount: 1, skipped: false, outcome: "failed" },
      ],
    } : null),
    policySnapshot: vi.fn(async () => ({ activeCommandId: null, activeRunId: null, latestAcceptedAt: null, acceptedByActorLastHour: 0 })),
    acceptCommand: vi.fn(async ({ command }) => {
      const existing = [...commands.values()].find((item) => item.actorId === command.actorId
        && item.operation === command.operation
        && item.idempotencyKey === command.idempotencyKey);
      if (existing) return existing.requestHash === command.requestHash
        ? { outcome: "reused" as const, command: existing }
        : { outcome: "idempotency_conflict" as const };
      commands.set(command.commandId, command);
      return { outcome: "accepted" as const, command };
    }),
    findIdempotentCommand: vi.fn(async ({ actorId, operation, idempotencyKey }) => [...commands.values()].find((item) => (
      item.actorId === actorId && item.operation === operation && item.idempotencyKey === idempotencyKey
    )) || null),
    findCommand: vi.fn(async (id) => commands.get(id) || null),
    deliveryStatus: vi.fn(async () => "pending" as const),
    recordRejectedDecision: vi.fn(async () => undefined),
  };
}

function service(repo = repository()) {
  return new PipelineOperationsService(repo, () => new Date("2026-08-22T12:00:00.000Z"), {
    commandId: () => "pipeline_cmd_test",
    runId: () => "pipeline_run_test",
    correlationId: () => "correlation_test",
  });
}

describe("PipelineOperationsService", () => {
  it("previews and accepts one bounded ingestion-only command after exact confirmation", async () => {
    const repo = repository();
    const subject = service(repo);
    const input = { operation: "trigger" as const, idempotencyKey: "manual-run-0001", reason: "Refresh approved EV sources", sourceIds: ["source-b", "source-a"] };
    const prepared = await subject.prepare(operator, input);

    expect(prepared.preview).toMatchObject({ ready: true, sourceIds: ["source-a", "source-b"], sourceCount: 2 });
    const receipt = await subject.accept(operator, input, prepared.confirmationPhrase);

    expect(receipt).toMatchObject({ commandId: "pipeline_cmd_test", runId: "pipeline_run_test", status: "accepted", sourceCount: 2 });
    expect(repo.acceptCommand).toHaveBeenCalledWith(expect.objectContaining({
      command: expect.objectContaining({
        active: true,
        confirmationHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        sourceIds: ["source-a", "source-b"],
      }),
    }));
  });

  it("requires scope and a fresh exact action-time confirmation", async () => {
    const repo = repository();
    const subject = service(repo);
    const input = { operation: "trigger" as const, idempotencyKey: "manual-run-0002", reason: "Refresh sources" };

    await expect(subject.prepare({ ...operator, scopes: [] }, input)).rejects.toMatchObject({ code: "pipeline_scope_required" });
    await expect(subject.accept(operator, input, "yes")).rejects.toMatchObject({ code: "pipeline_confirmation_mismatch" });
    expect(repo.acceptCommand).not.toHaveBeenCalled();
    expect(repo.recordRejectedDecision).toHaveBeenCalledWith(expect.objectContaining({ reasonCode: "pipeline_confirmation_mismatch" }));
  });

  it("derives retry sources only from immutable failed outcomes", async () => {
    const repo = repository();
    const subject = service(repo);
    const input = { operation: "retry_failed_sources" as const, idempotencyKey: "retry-run-000001", reason: "Retry failed source", originalRunId: "failed-run" };

    const prepared = await subject.prepare(operator, input);

    expect(prepared.preview).toMatchObject({ sourceIds: ["source-b"], originalRunId: "failed-run" });
    await expect(subject.prepare(operator, { ...input, sourceIds: ["source-a"] })).rejects.toMatchObject({ code: "pipeline_retry_sources_immutable" });
  });

  it("fails closed for active, cooldown, and rate-limit policy blockers", async () => {
    const repo = repository();
    (repo.policySnapshot as ReturnType<typeof vi.fn>).mockResolvedValue({
      activeCommandId: "active-command",
      activeRunId: "active-run",
      latestAcceptedAt: "2026-08-22T11:59:30.000Z",
      acceptedByActorLastHour: 6,
    });
    const subject = service(repo);
    const input = { operation: "trigger" as const, idempotencyKey: "manual-run-0003", reason: "Refresh sources" };
    const prepared = await subject.prepare(operator, input);

    expect(prepared.preview.ready).toBe(false);
    expect(prepared.preview.blockers.map((item) => item.code)).toEqual([
      "pipeline_active_command",
      "pipeline_active_run",
      "pipeline_cooldown",
      "pipeline_rate_limited",
    ]);
    await expect(subject.accept(operator, input, prepared.confirmationPhrase)).rejects.toBeInstanceOf(PipelineOperationError);
  });

  it("surfaces authoritative idempotency conflicts with a stable safe code", async () => {
    const repo = repository();
    (repo.acceptCommand as ReturnType<typeof vi.fn>).mockResolvedValue({ outcome: "idempotency_conflict" });
    const subject = service(repo);
    const input = { operation: "trigger" as const, idempotencyKey: "manual-run-0004", reason: "Refresh sources" };
    const prepared = await subject.prepare(operator, input);

    await expect(subject.accept(operator, input, prepared.confirmationPhrase)).rejects.toMatchObject({
      code: "pipeline_idempotency_conflict",
    });
  });

  it("returns the stable receipt for an identical retry and rejects a changed request hash", async () => {
    const repo = repository();
    const subject = service(repo);
    const input = { operation: "trigger" as const, idempotencyKey: "manual-run-stable", reason: "Refresh approved sources" };
    const prepared = await subject.prepare(operator, input);
    const first = await subject.accept(operator, input, prepared.confirmationPhrase);
    const replayPrepared = await subject.prepare(operator, input);
    const replay = await subject.accept(operator, input, replayPrepared.confirmationPhrase);

    expect(replay).toEqual({ ...first, idempotentReplay: true });
    await expect(subject.prepare(operator, { ...input, reason: "Different authorized purpose" })).rejects.toMatchObject({
      code: "pipeline_idempotency_conflict",
    });
  });
});
