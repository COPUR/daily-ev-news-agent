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
      checkReadiness: vi.fn(async () => undefined),
      publish: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const dispatcher = new EventOutboxDispatcher(repository, broker, {
      enabled: true,
      pollIntervalMs: 60_000,
    });

    await dispatcher.start();
    await vi.waitFor(() => expect(dispatcher.getStatus().connected).toBe(true));

    expect(broker.checkReadiness).toHaveBeenCalledTimes(1);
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
      connect: vi.fn(async () => undefined),
      checkReadiness: vi.fn(async () => { throw new Error("broker unavailable"); }),
      publish: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const dispatcher = new EventOutboxDispatcher(repository, broker, {
      enabled: true,
      pollIntervalMs: 60_000,
    });

    await expect(dispatcher.start()).resolves.toMatchObject({ started: true, connected: false });
    await vi.waitFor(() => expect(repository.claimBatch).toHaveBeenCalledTimes(1));
    expect(dispatcher.getStatus()).toMatchObject({ started: true, connected: false });

    await dispatcher.stop();
    expect(broker.close).toHaveBeenCalledTimes(1);
  });

  it("actively removes stale readiness after broker loss and recovers", async () => {
    const repository = {
      claimBatch: vi.fn(async () => []),
      recordDispatchRun: vi.fn(async () => undefined),
    } as unknown as EventOutboxRepository;
    let available = true;
    const broker: EventBrokerPublisher = {
      provider: "rabbitmq",
      connect: vi.fn(async () => undefined),
      checkReadiness: vi.fn(async () => {
        if (!available) throw new Error("broker unavailable");
      }),
      publish: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const dispatcher = new EventOutboxDispatcher(repository, broker, {
      enabled: true,
      pollIntervalMs: 60_000,
    });

    expect(await dispatcher.checkReadiness()).toBe(false);
    await dispatcher.start();
    await vi.waitFor(() => expect(dispatcher.getStatus().connected).toBe(true));
    expect(await dispatcher.checkReadiness()).toBe(true);
    expect(dispatcher.getStatus().connected).toBe(true);
    available = false;
    expect(await dispatcher.checkReadiness()).toBe(false);
    expect(dispatcher.getStatus().connected).toBe(false);
    available = true;
    expect(await dispatcher.checkReadiness()).toBe(true);
    expect(dispatcher.getStatus().connected).toBe(true);
    await dispatcher.stop();
  });

  it("waits for an in-flight startup before closing and never polls after stop", async () => {
    let releaseReadiness: (() => void) | undefined;
    const repository = {
      claimBatch: vi.fn(async () => []),
      recordDispatchRun: vi.fn(async () => undefined),
    } as unknown as EventOutboxRepository;
    const broker: EventBrokerPublisher = {
      provider: "rabbitmq",
      connect: vi.fn(async () => undefined),
      checkReadiness: vi.fn(() => new Promise<void>((resolve) => { releaseReadiness = resolve; })),
      publish: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const dispatcher = new EventOutboxDispatcher(repository, broker, {
      enabled: true,
      pollIntervalMs: 60_000,
    });

    await expect(dispatcher.start()).resolves.toMatchObject({ started: true, connected: false });
    await vi.waitFor(() => expect(broker.checkReadiness).toHaveBeenCalledTimes(1));
    const stopping = dispatcher.stop();
    expect(broker.close).not.toHaveBeenCalled();
    releaseReadiness?.();
    await stopping;

    expect(repository.claimBatch).not.toHaveBeenCalled();
    expect(broker.close).toHaveBeenCalledTimes(1);
    expect(dispatcher.getStatus()).toMatchObject({ started: false, connected: false });
  });

  it("drains an active dispatch before closing the broker", async () => {
    let releaseClaim: (() => void) | undefined;
    const repository = {
      claimBatch: vi.fn(() => new Promise<[]>((resolve) => { releaseClaim = () => resolve([]); })),
      recordDispatchRun: vi.fn(async () => undefined),
    } as unknown as EventOutboxRepository;
    const broker: EventBrokerPublisher = {
      provider: "rabbitmq",
      connect: vi.fn(async () => undefined),
      checkReadiness: vi.fn(async () => undefined),
      publish: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const dispatcher = new EventOutboxDispatcher(repository, broker, {
      enabled: true,
      pollIntervalMs: 60_000,
    });

    await dispatcher.start();
    await vi.waitFor(() => expect(repository.claimBatch).toHaveBeenCalledTimes(1));
    const stopping = dispatcher.stop();
    expect(broker.close).not.toHaveBeenCalled();
    releaseClaim?.();
    await stopping;
    expect(broker.close).toHaveBeenCalledTimes(1);
  });

  it("does not make application startup wait for a pending row's unavailable broker", async () => {
    let rejectPublish: ((error: Error) => void) | undefined;
    const repository = {
      claimBatch: vi.fn(async () => [{
        eventId: "event-1",
        idempotencyKey: "event-1",
        topic: "news.created",
        key: "news-1",
        aggregateId: "news-1",
        correlationId: "correlation-1",
        version: 1,
        occurredAt: new Date().toISOString(),
        payload: {},
        source: "test",
        attempts: 0,
      }]),
      markFailed: vi.fn(async () => ({ status: "failed" })),
      recordDispatchRun: vi.fn(async () => undefined),
    } as unknown as EventOutboxRepository;
    const broker: EventBrokerPublisher = {
      provider: "rabbitmq",
      connect: vi.fn(async () => undefined),
      checkReadiness: vi.fn(async () => undefined),
      publish: vi.fn(() => new Promise<void>((_resolve, reject) => { rejectPublish = reject; })),
      close: vi.fn(async () => undefined),
    };
    const dispatcher = new EventOutboxDispatcher(repository, broker, {
      enabled: true,
      pollIntervalMs: 60_000,
    });

    await expect(dispatcher.start()).resolves.toMatchObject({ started: true });
    await vi.waitFor(() => expect(broker.publish).toHaveBeenCalledTimes(1));
    const stopping = dispatcher.stop();
    expect(broker.close).not.toHaveBeenCalled();
    rejectPublish?.(new Error("broker unavailable"));
    await stopping;

    expect(repository.markFailed).toHaveBeenCalledTimes(1);
    expect(broker.close).toHaveBeenCalledTimes(1);
  });

  it("requires every policy-selected broker before reporting connected readiness", async () => {
    const repository = {
      claimBatch: vi.fn(async () => []),
      recordDispatchRun: vi.fn(async () => undefined),
    } as unknown as EventOutboxRepository;
    let rabbitAvailable = false;
    const kafka: EventBrokerPublisher = {
      provider: "kafka",
      connect: vi.fn(async () => undefined),
      checkReadiness: vi.fn(async () => undefined),
      publish: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const rabbit: EventBrokerPublisher = {
      provider: "rabbitmq",
      connect: vi.fn(async () => undefined),
      checkReadiness: vi.fn(async () => {
        if (!rabbitAvailable) throw new Error("rabbit unavailable");
      }),
      publish: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const dispatcher = new EventOutboxDispatcher(repository, undefined, {
      enabled: true,
      pollIntervalMs: 60_000,
      readinessBrokers: [kafka, rabbit],
    });

    await dispatcher.start();
    await vi.waitFor(() => expect(repository.claimBatch).toHaveBeenCalledTimes(1));
    expect(dispatcher.getStatus().connected).toBe(false);
    expect(await dispatcher.checkReadiness()).toBe(false);

    rabbitAvailable = true;
    expect(await dispatcher.checkReadiness()).toBe(true);
    expect(dispatcher.getStatus().connected).toBe(true);
    await dispatcher.stop();
    expect(kafka.close).toHaveBeenCalledTimes(1);
    expect(rabbit.close).toHaveBeenCalledTimes(1);
  });

  it("serializes a restart behind the previous generation's complete shutdown", async () => {
    let releaseFirstReadiness: (() => void) | undefined;
    let readinessAttempt = 0;
    const repository = {
      claimBatch: vi.fn(async () => []),
      recordDispatchRun: vi.fn(async () => undefined),
    } as unknown as EventOutboxRepository;
    const checkReadiness = vi.fn(() => {
      readinessAttempt += 1;
      if (readinessAttempt === 1) {
        return new Promise<void>((resolve) => { releaseFirstReadiness = resolve; });
      }
      return Promise.resolve();
    });
    const close = vi.fn(async () => undefined);
    const broker: EventBrokerPublisher = {
      provider: "rabbitmq",
      connect: vi.fn(async () => undefined),
      checkReadiness,
      publish: vi.fn(async () => undefined),
      close,
    };
    const dispatcher = new EventOutboxDispatcher(repository, broker, {
      enabled: true,
      pollIntervalMs: 60_000,
    });

    await dispatcher.start();
    await vi.waitFor(() => expect(broker.checkReadiness).toHaveBeenCalledTimes(1));
    const stopping = dispatcher.stop();
    const restarting = dispatcher.start();
    expect(broker.checkReadiness).toHaveBeenCalledTimes(1);
    expect(broker.close).not.toHaveBeenCalled();

    releaseFirstReadiness?.();
    await stopping;
    await restarting;
    await vi.waitFor(() => expect(dispatcher.getStatus().connected).toBe(true));

    expect(broker.close).toHaveBeenCalledTimes(1);
    expect(broker.checkReadiness).toHaveBeenCalledTimes(2);
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(checkReadiness.mock.invocationCallOrder[1]);
    expect(dispatcher.getStatus()).toMatchObject({ started: true, connected: true });

    await dispatcher.stop();
    expect(broker.close).toHaveBeenCalledTimes(2);
  });
});
