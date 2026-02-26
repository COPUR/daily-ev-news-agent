import { describe, expect, it } from "vitest";
import { createCanonicalEventEnvelope } from "../src/services/eventing/envelope.js";

describe("event envelope", () => {
  it("builds canonical envelope with defaults and compatibility aliases", () => {
    const envelope = createCanonicalEventEnvelope({
      topic: "pricing.scrape.requested",
      key: "tenant-a",
      payload: { cpoKey: "zes" },
      offset: 7,
      eventIdPrefix: "cpo_evt_",
    });

    expect(envelope.eventId).toBe("cpo_evt_00000007");
    expect(envelope.idempotencyKey).toBe("cpo_evt_00000007");
    expect(envelope.id).toBe(envelope.eventId);
    expect(envelope.aggregateId).toBe("tenant-a");
    expect(envelope.correlationId).toBe("tenant-a");
    expect(envelope.version).toBe(1);
    expect(envelope.topic).toBe("pricing.scrape.requested");
    expect(envelope.publishedAt).toBe(envelope.occurredAt);
  });

  it("normalizes invalid input values", () => {
    const envelope = createCanonicalEventEnvelope({
      topic: "dedup.run.requested",
      key: " ",
      payload: { runId: "run-1" },
      offset: -5,
      version: 0,
      aggregateId: " ",
      correlationId: " ",
      eventIdPrefix: "dedup_evt_",
    });

    expect(envelope.key).toBe("default");
    expect(envelope.aggregateId).toBe("default");
    expect(envelope.correlationId).toBe("default");
    expect(envelope.version).toBe(1);
    expect(envelope.offset).toBe(1);
    expect(envelope.eventId).toBe("dedup_evt_00000001");
    expect(envelope.idempotencyKey).toBe("dedup_evt_00000001");
  });

  it("respects explicit canonical metadata", () => {
    const envelope = createCanonicalEventEnvelope({
      topic: "dedup.run.completed",
      key: "run-77",
      payload: { runId: "run-77" },
      offset: 3,
      eventId: "custom_event_id",
      aggregateId: "dedup-run-77",
      correlationId: "corr-77",
      version: 2,
      occurredAt: "2026-02-26T10:00:00.000Z",
      idempotencyKey: "dedup-run-77-v2",
    });

    expect(envelope.eventId).toBe("custom_event_id");
    expect(envelope.idempotencyKey).toBe("dedup-run-77-v2");
    expect(envelope.aggregateId).toBe("dedup-run-77");
    expect(envelope.correlationId).toBe("corr-77");
    expect(envelope.version).toBe(2);
    expect(envelope.occurredAt).toBe("2026-02-26T10:00:00.000Z");
    expect(envelope.publishedAt).toBe("2026-02-26T10:00:00.000Z");
  });
});
