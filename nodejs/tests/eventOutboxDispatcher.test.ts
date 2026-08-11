import { describe, expect, it, vi } from "vitest";
import type { EventBrokerPublisher } from "../src/services/eventing/broker.js";
import {
  EventOutboxDispatcher,
  type EventOutboxRepository,
} from "../src/services/eventing/outbox.js";

describe("event outbox dispatcher lifecycle", () => {
  it("warms the broker connection even when the outbox is empty", async () => {
    const repository = {
      claimBatch: vi.fn(async () => []),
      recordDispatchRun: vi.fn(async () => undefined),
    } as unknown as EventOutboxRepository;
    const broker: EventBrokerPublisher = {
      provider: "kafka",
      connect: vi.fn(async () => undefined),
      publish: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const dispatcher = new EventOutboxDispatcher(repository, broker, {
      enabled: true,
      pollIntervalMs: 60_000,
    });

    dispatcher.start();
    await vi.waitFor(() => expect(dispatcher.getStatus().connected).toBe(true));

    expect(broker.connect).toHaveBeenCalledTimes(1);
    expect(repository.claimBatch).toHaveBeenCalledTimes(1);

    await dispatcher.stop();
    expect(broker.close).toHaveBeenCalledTimes(1);
  });

  it("keeps startup non-blocking when broker warmup fails", async () => {
    const repository = {
      claimBatch: vi.fn(async () => []),
      recordDispatchRun: vi.fn(async () => undefined),
    } as unknown as EventOutboxRepository;
    const broker: EventBrokerPublisher = {
      provider: "kafka",
      connect: vi.fn(async () => { throw new Error("broker unavailable"); }),
      publish: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const dispatcher = new EventOutboxDispatcher(repository, broker, {
      enabled: true,
      pollIntervalMs: 60_000,
    });

    expect(() => dispatcher.start()).not.toThrow();
    await vi.waitFor(() => expect(repository.claimBatch).toHaveBeenCalledTimes(1));
    expect(dispatcher.getStatus()).toMatchObject({ started: true, connected: false });

    await dispatcher.stop();
    expect(broker.close).not.toHaveBeenCalled();
  });
});
