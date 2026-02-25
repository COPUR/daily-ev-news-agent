import { describe, expect, it } from "vitest";
import { InMemoryKafkaLikeEventBus } from "../src/services/cpoPricingEngine/eventBus.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("InMemoryKafkaLikeEventBus", () => {
  it("delivers each topic event to every consumer group", async () => {
    const bus = new InMemoryKafkaLikeEventBus();
    const groupA: number[] = [];
    const groupB: number[] = [];

    bus.subscribe<number>({
      topic: "pricing.scrape.requested",
      groupId: "scraper-group-a",
      handler: async (event) => {
        groupA.push(event.payload);
      },
    });
    bus.subscribe<number>({
      topic: "pricing.scrape.requested",
      groupId: "scraper-group-b",
      handler: async (event) => {
        groupB.push(event.payload);
      },
    });

    await bus.publish("pricing.scrape.requested", "tenant-a", 1);
    await bus.publish("pricing.scrape.requested", "tenant-a", 2);
    await bus.publish("pricing.scrape.requested", "tenant-a", 3);
    await bus.waitForIdle();

    expect(groupA).toEqual([1, 2, 3]);
    expect(groupB).toEqual([1, 2, 3]);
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
});
