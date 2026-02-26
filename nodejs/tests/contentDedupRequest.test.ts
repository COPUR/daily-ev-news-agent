import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../src/config/env.js";
import { requestDedupRunFromContentApplication } from "../src/services/content/application.js";
import { eventOutboxRepository } from "../src/services/eventing/outbox.js";

describe("requestDedupRunFromContentApplication", () => {
  const originalOutboxEnabled = env.EVENT_OUTBOX_ENABLED;
  const originalOutboxStrict = env.EVENT_OUTBOX_STRICT;

  afterEach(() => {
    env.EVENT_OUTBOX_ENABLED = originalOutboxEnabled;
    env.EVENT_OUTBOX_STRICT = originalOutboxStrict;
    vi.restoreAllMocks();
  });

  it("emits dedup.run.requested event and executes dedup runner", async () => {
    env.EVENT_OUTBOX_ENABLED = true;
    env.EVENT_OUTBOX_STRICT = true;

    const enqueueSpy = vi.spyOn(eventOutboxRepository, "enqueue").mockResolvedValue(true);
    const runner = {
      runRecent: vi.fn(async () => ({
        runId: "dedup-run-1",
        status: "success" as const,
        duplicatesCount: 4,
      })),
    };

    const result = await requestDedupRunFromContentApplication({
      runId: "pipeline-run-1",
      days: 3,
      trigger: "pipeline",
      runner,
      occurredAt: "2026-02-26T00:00:00.000Z",
    });

    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    const [envelope, enqueueOptions] = enqueueSpy.mock.calls[0];
    expect(envelope.topic).toBe("dedup.run.requested");
    expect(envelope.key).toBe("pipeline-run-1");
    expect(envelope.version).toBe(1);
    expect(envelope.payload?.contractVersion).toBe(1);
    expect(envelope.payload?.runId).toBe("pipeline-run-1");
    expect(envelope.payload?.days).toBe(3);
    expect(envelope.payload?.trigger).toBe("pipeline");
    expect(enqueueOptions?.source).toBe("content.application");
    expect(runner.runRecent).toHaveBeenCalledWith(3, { trigger: "pipeline" });

    expect(result).toEqual({
      duplicatesCount: 4,
      requestedEventId: envelope.eventId,
      dedupRunId: "dedup-run-1",
      dedupStatus: "success",
    });
  });

  it("continues in non-strict mode when outbox enqueue fails", async () => {
    env.EVENT_OUTBOX_ENABLED = true;
    env.EVENT_OUTBOX_STRICT = false;

    vi.spyOn(eventOutboxRepository, "enqueue").mockRejectedValue(new Error("outbox down"));
    const runner = {
      runRecent: vi.fn(async () => ({
        runId: "dedup-run-2",
        status: "success" as const,
        duplicatesCount: 2,
      })),
    };

    const result = await requestDedupRunFromContentApplication({
      runId: "pipeline-run-2",
      days: 5,
      trigger: "pipeline",
      runner,
    });

    expect(runner.runRecent).toHaveBeenCalledWith(5, { trigger: "pipeline" });
    expect(result.requestedEventId).toBeNull();
    expect(result.duplicatesCount).toBe(2);
    expect(result.dedupRunId).toBe("dedup-run-2");
    expect(result.dedupStatus).toBe("success");
  });

  it("fails in strict mode when outbox enqueue fails", async () => {
    env.EVENT_OUTBOX_ENABLED = true;
    env.EVENT_OUTBOX_STRICT = true;

    vi.spyOn(eventOutboxRepository, "enqueue").mockRejectedValue(new Error("outbox down"));
    const runner = {
      runRecent: vi.fn(async () => ({
        runId: "dedup-run-3",
        status: "success" as const,
        duplicatesCount: 1,
      })),
    };

    await expect(
      requestDedupRunFromContentApplication({
        runId: "pipeline-run-3",
        days: 4,
        trigger: "pipeline",
        runner,
      }),
    ).rejects.toThrow(/outbox down/i);
    expect(runner.runRecent).not.toHaveBeenCalled();
  });
});
