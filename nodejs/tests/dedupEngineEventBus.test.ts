import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../src/config/env.js";
import { InMemoryDedupEventBus } from "../src/services/dedupEngine/eventBus.js";
import { createCanonicalEventEnvelope } from "../src/services/eventing/envelope.js";
import { eventOutboxRepository } from "../src/services/eventing/outbox.js";
import { logger } from "../src/utils/logger.js";

describe("dedup engine event bus", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("publishes events, supports unsubscribe, and defaults empty keys", async () => {
    const bus = new InMemoryDedupEventBus();
    const seen: string[] = [];

    const unsubscribe = bus.subscribe("dedup.run.completed", (event) => {
      seen.push(`${event.topic}:${event.key}:${event.offset}`);
    });

    const first = await bus.publish("dedup.run.completed", "", {
      runId: "r1",
    });
    expect(first.key).toBe("default");
    expect(first.id).toContain("dedup_evt_");
    expect(first.eventId).toBe(first.id);
    expect(first.aggregateId).toBe("default");
    expect(first.correlationId).toBe("default");
    expect(first.version).toBe(1);
    expect(first.occurredAt).toBe(first.publishedAt);
    expect(seen).toHaveLength(1);

    unsubscribe();
    await bus.publish("dedup.run.completed", "r1", {
      runId: "r1",
    });
    expect(seen).toHaveLength(1);

    const listedDefault = bus.listEventsByKey("");
    expect(listedDefault.map((item) => item.key)).toEqual(["default"]);
  });

  it("handles outbox enqueue errors in strict and non-strict mode", async () => {
    const bus = new InMemoryDedupEventBus();
    const enqueueSpy = vi.spyOn(eventOutboxRepository, "enqueue").mockRejectedValue(new Error("outbox failed"));
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => logger);
    const originalEnabled = env.EVENT_OUTBOX_ENABLED;
    const originalStrict = env.EVENT_OUTBOX_STRICT;

    env.EVENT_OUTBOX_ENABLED = true;
    env.EVENT_OUTBOX_STRICT = false;
    await expect(bus.publish("dedup.run.completed", "run-1", { runId: "run-1" })).resolves.toBeTruthy();
    expect(warnSpy).toHaveBeenCalled();

    env.EVENT_OUTBOX_STRICT = true;
    await expect(bus.publish("dedup.run.completed", "run-1", { runId: "run-1" })).rejects.toThrow(/outbox failed/i);
    expect(errorSpy).toHaveBeenCalled();
    expect(enqueueSpy).toHaveBeenCalled();

    env.EVENT_OUTBOX_ENABLED = originalEnabled;
    env.EVENT_OUTBOX_STRICT = originalStrict;
  });

  it("skips duplicate delivery by idempotency key", async () => {
    const bus = new InMemoryDedupEventBus();
    const seen: string[] = [];

    bus.subscribe("dedup.run.completed", async (event) => {
      seen.push(`${event.eventId}:${event.idempotencyKey}`);
    });

    const first = createCanonicalEventEnvelope({
      topic: "dedup.run.completed",
      key: "run-1",
      payload: { runId: "run-1", stage: 1 },
      offset: 1,
      eventId: "dedup-evt-1",
      idempotencyKey: "dedup.run.completed:run-1",
    });
    const duplicate = createCanonicalEventEnvelope({
      topic: "dedup.run.completed",
      key: "run-1",
      payload: { runId: "run-1", stage: 2 },
      offset: 2,
      eventId: "dedup-evt-2",
      idempotencyKey: "dedup.run.completed:run-1",
    });

    await bus.publishEnvelope(first);
    await bus.publishEnvelope(duplicate);

    expect(seen).toEqual([`dedup-evt-1:${first.idempotencyKey}`]);
  });
});
