import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../src/config/env.js";
import { InMemoryKafkaLikeEventBus } from "../src/services/cpoPricingEngine/eventBus.js";
import { createCanonicalEventEnvelope } from "../src/services/eventing/envelope.js";
import { eventOutboxRepository } from "../src/services/eventing/outbox.js";
import { logger } from "../src/utils/logger.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("InMemoryKafkaLikeEventBus", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("delivers each topic event to every consumer group", async () => {
    const bus = new InMemoryKafkaLikeEventBus();
    const groupA: number[] = [];
    const groupB: number[] = [];
    const eventIds: string[] = [];

    bus.subscribe<number>({
      topic: "pricing.scrape.requested",
      groupId: "scraper-group-a",
      handler: async (event) => {
        groupA.push(event.payload);
        eventIds.push(event.eventId);
      },
    });
    bus.subscribe<number>({
      topic: "pricing.scrape.requested",
      groupId: "scraper-group-b",
      handler: async (event) => {
        groupB.push(event.payload);
      },
    });

    const first = await bus.publish("pricing.scrape.requested", "tenant-a", 1);
    await bus.publish("pricing.scrape.requested", "tenant-a", 2);
    await bus.publish("pricing.scrape.requested", "tenant-a", 3);
    await bus.waitForIdle();

    expect(groupA).toEqual([1, 2, 3]);
    expect(groupB).toEqual([1, 2, 3]);
    expect(first.eventId).toContain("cpo_evt_");
    expect(first.aggregateId).toBe("tenant-a");
    expect(first.correlationId).toBe("tenant-a");
    expect(first.id).toBe(first.eventId);
    expect(first.publishedAt).toBe(first.occurredAt);
    expect(eventIds.every((item) => item.startsWith("cpo_evt_"))).toBe(true);
  });

  it("runs handlers in parallel up to concurrency inside same group", async () => {
    const bus = new InMemoryKafkaLikeEventBus();
    let active = 0;
    let maxActive = 0;

    bus.subscribe<number>({
      topic: "pricing.scrape.requested",
      groupId: "scraper-workers",
      concurrency: 3,
      handler: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await delay(30);
        active -= 1;
      },
    });

    await Promise.all([
      bus.publish("pricing.scrape.requested", "tenant-a", 1),
      bus.publish("pricing.scrape.requested", "tenant-a", 2),
      bus.publish("pricing.scrape.requested", "tenant-a", 3),
    ]);
    await bus.waitForIdle();

    expect(maxActive).toBeGreaterThan(1);
  });

  it("skips duplicate deliveries by idempotency key per consumer group", async () => {
    const bus = new InMemoryKafkaLikeEventBus();
    const received: string[] = [];

    bus.subscribe<Record<string, unknown>>({
      topic: "pricing.scrape.requested",
      groupId: "scraper-workers",
      handler: async (event) => {
        received.push(`${event.eventId}:${event.idempotencyKey}`);
      },
    });

    const first = createCanonicalEventEnvelope({
      topic: "pricing.scrape.requested",
      key: "tenant-a",
      payload: { seq: 1 },
      offset: 11,
      eventId: "evt-original",
      idempotencyKey: "tenant-a:pricing.scrape.requested:cpo-1",
    });
    const duplicate = createCanonicalEventEnvelope({
      topic: "pricing.scrape.requested",
      key: "tenant-a",
      payload: { seq: 2 },
      offset: 12,
      eventId: "evt-duplicate",
      idempotencyKey: "tenant-a:pricing.scrape.requested:cpo-1",
    });

    await bus.publishEnvelope(first);
    await bus.publishEnvelope(duplicate);
    await bus.waitForIdle();

    expect(received).toEqual([`evt-original:${first.idempotencyKey}`]);
  });

  it("throws on duplicate group subscription for same topic", () => {
    const bus = new InMemoryKafkaLikeEventBus();

    bus.subscribe<number>({
      topic: "pricing.scrape.requested",
      groupId: "scraper-workers",
      handler: async () => undefined,
    });

    expect(() =>
      bus.subscribe<number>({
        topic: "pricing.scrape.requested",
        groupId: "scraper-workers",
        handler: async () => undefined,
      }),
    ).toThrow(/already exists/i);
  });

  it("supports unsubscribe, validates required fields, and handles handler errors", async () => {
    const bus = new InMemoryKafkaLikeEventBus();
    const handled: number[] = [];

    const unsubscribe = bus.subscribe<number>({
      topic: "pricing.scrape.requested",
      groupId: "scraper-workers",
      handler: async (event) => {
        handled.push(event.payload);
        if (event.payload === 1) {
          throw new Error("boom");
        }
      },
    });

    await bus.publish("pricing.scrape.requested", "tenant-a", 1);
    await bus.waitForIdle();
    expect(handled).toEqual([1]);

    unsubscribe();
    await bus.publish("pricing.scrape.requested", "tenant-a", 2);
    await bus.waitForIdle();
    expect(handled).toEqual([1]);

    expect(() =>
      bus.subscribe({
        topic: " ",
        groupId: "x",
        handler: async () => undefined,
      }),
    ).toThrow(/required/i);
    await expect(bus.publish("", "tenant-a", 1)).rejects.toThrow(/topic is required/i);
    await expect(
      bus.publishEnvelope({
        topic: " ",
        key: "tenant-a",
        payload: { ok: true },
        offset: 1,
        eventId: "evt-bad-topic",
        idempotencyKey: "evt-bad-topic",
        aggregateId: "tenant-a",
        correlationId: "tenant-a",
        version: 1,
        occurredAt: new Date().toISOString(),
        id: "evt-bad-topic",
        publishedAt: new Date().toISOString(),
      }),
    ).rejects.toThrow(/topic is required/i);
  });

  it("times out waitForIdle when consumer blocks", async () => {
    const bus = new InMemoryKafkaLikeEventBus();
    let release: (() => void) | null = null;
    const blocker = new Promise<void>((resolve) => {
      release = resolve;
    });

    bus.subscribe<number>({
      topic: "pricing.scrape.requested",
      groupId: "scraper-workers",
      handler: async () => blocker,
    });

    await bus.publish("pricing.scrape.requested", "tenant-a", 1);
    await expect(bus.waitForIdle(120)).rejects.toThrow(/event_bus_timeout/i);

    release?.();
    await bus.waitForIdle();
  });

  it("handles outbox enqueue errors in strict and non-strict modes", async () => {
    const bus = new InMemoryKafkaLikeEventBus();
    const enqueueSpy = vi.spyOn(eventOutboxRepository, "enqueue").mockRejectedValue(new Error("outbox down"));
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => logger);
    const originalEnabled = env.EVENT_OUTBOX_ENABLED;
    const originalStrict = env.EVENT_OUTBOX_STRICT;

    env.EVENT_OUTBOX_ENABLED = true;
    env.EVENT_OUTBOX_STRICT = false;
    await expect(bus.publish("pricing.scrape.requested", "tenant-a", { ok: true })).resolves.toBeTruthy();
    expect(warnSpy).toHaveBeenCalled();

    env.EVENT_OUTBOX_STRICT = true;
    await expect(bus.publish("pricing.scrape.requested", "tenant-a", { ok: true })).rejects.toThrow(/outbox down/i);
    expect(errorSpy).toHaveBeenCalled();
    expect(enqueueSpy).toHaveBeenCalled();

    env.EVENT_OUTBOX_ENABLED = originalEnabled;
    env.EVENT_OUTBOX_STRICT = originalStrict;
  });

  it("evicts oldest processed idempotency keys after maxTrackedKeys", async () => {
    const bus = new InMemoryKafkaLikeEventBus();
    const handled: string[] = [];
    bus.subscribe<Record<string, unknown>>({
      topic: "pricing.scrape.requested",
      groupId: "scraper-workers",
      idempotency: {
        enabled: true,
        maxTrackedKeys: 100,
      },
      handler: async (event) => {
        handled.push(event.eventId);
      },
    });

    await bus.publishEnvelope(
      createCanonicalEventEnvelope({
        topic: "pricing.scrape.requested",
        key: "tenant-a",
        payload: { seq: 1 },
        offset: 1,
        eventId: "evt-1",
        idempotencyKey: "idem-1",
      }),
    );

    for (let idx = 2; idx <= 101; idx += 1) {
      await bus.publishEnvelope(
        createCanonicalEventEnvelope({
          topic: "pricing.scrape.requested",
          key: "tenant-a",
          payload: { seq: idx },
          offset: idx,
          eventId: `evt-${idx}`,
          idempotencyKey: `idem-${idx}`,
        }),
      );
    }

    await bus.publishEnvelope(
      createCanonicalEventEnvelope({
        topic: "pricing.scrape.requested",
        key: "tenant-a",
        payload: { seq: 1001 },
        offset: 1001,
        eventId: "evt-1-replayed",
        idempotencyKey: "idem-1",
      }),
    );

    await bus.waitForIdle();
    expect(handled[0]).toBe("evt-1");
    expect(handled[handled.length - 1]).toBe("evt-1-replayed");
    expect(handled).toHaveLength(102);
  });
});
