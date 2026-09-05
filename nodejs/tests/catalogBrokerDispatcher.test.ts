import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config/env.js", () => ({
  env: {
    LOG_LEVEL_RESOLVED: "silent",
    CATALOG_BROKER_DISPATCHER_ENABLED: true,
    CATALOG_BROKER_BATCH_SIZE: 25,
    CATALOG_BROKER_CLAIM_TTL_MS: 60_000,
    CATALOG_BROKER_POLL_INTERVAL_MS: 2_000,
  },
}));

import type { CatalogBrokerOutboxPort, CatalogEventPublisherPort } from "../src/services/catalog/ports.js";
import { CatalogBrokerDispatcher } from "../src/services/catalog/brokerDispatcher.js";
import { CatalogEventBrokerPublisher } from "../src/services/catalog/brokerPublisher.js";
import type { EventBrokerPublisher, EventBrokerRoutingDecision } from "../src/services/eventing/broker.js";

function event() {
  return {
    deliveryId: "delivery-1",
    id: "event-1",
    aggregateId: "product-1",
    aggregateVersion: 2,
    eventType: "catalog.product.changed",
    payloadJson: JSON.stringify({ productId: "product-1", reason: "import_updated" }),
    attempts: 1,
    occurredAt: "2026-08-05T00:00:00.000Z",
  };
}

function outboxStub(): CatalogBrokerOutboxPort {
  return {
    claimBrokerEvents: vi.fn(async () => [event()]),
    markBrokerDispatched: vi.fn(async () => undefined),
    markBrokerFailed: vi.fn(async () => undefined),
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

describe("catalog broker dispatcher", () => {
  it("publishes a committed catalog event then marks only its broker delivery complete", async () => {
    const outbox = outboxStub();
    const publisher: CatalogEventPublisherPort = {
      publish: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const dispatcher = new CatalogBrokerDispatcher(outbox, publisher);

    await expect(dispatcher.dispatchOnce()).resolves.toBe(1);
    expect(publisher.publish).toHaveBeenCalledWith(event());
    expect(outbox.markBrokerDispatched).toHaveBeenCalledWith("delivery-1");
    expect(outbox.markBrokerFailed).not.toHaveBeenCalled();
  });

  it("keeps a broker event retryable after a publish failure", async () => {
    const outbox = outboxStub();
    const publisher: CatalogEventPublisherPort = {
      publish: vi.fn(async () => { throw new Error("broker unavailable"); }),
      close: vi.fn(async () => undefined),
    };
    const dispatcher = new CatalogBrokerDispatcher(outbox, publisher);

    await dispatcher.dispatchOnce();
    expect(outbox.markBrokerDispatched).not.toHaveBeenCalled();
    expect(outbox.markBrokerFailed).toHaveBeenCalledWith(
      "delivery-1",
      expect.stringContaining("broker unavailable"),
      1_000,
    );
  });

  it("drains an in-flight catalog publish before server shutdown closes the shared broker", async () => {
    const publishGate = deferred();
    const order: string[] = [];
    const outbox = outboxStub();
    outbox.markBrokerDispatched = vi.fn(async () => { order.push("marked-dispatched"); });
    const sharedBroker: EventBrokerPublisher = {
      provider: "kafka",
      connect: vi.fn(async () => undefined),
      checkReadiness: vi.fn(async () => undefined),
      publish: vi.fn(async () => {
        await publishGate.promise;
        order.push("publish-complete");
      }),
      close: vi.fn(async () => { order.push("shared-broker-close"); }),
    };
    const decision: EventBrokerRoutingDecision = {
      topic: "catalog.product.changed",
      selectedProvider: "kafka",
      recommendedProvider: "kafka",
      reason: "test",
      warning: null,
    };
    const publisher = new CatalogEventBrokerPublisher(() => ({ publisher: sharedBroker, decision }));
    const dispatcher = new CatalogBrokerDispatcher(outbox, publisher);

    const dispatch = dispatcher.dispatchOnce();
    await vi.waitFor(() => expect(sharedBroker.publish).toHaveBeenCalledTimes(1));
    const shutdown = (async () => {
      await dispatcher.stop();
      await sharedBroker.close();
    })();

    await Promise.resolve();
    expect(sharedBroker.close).not.toHaveBeenCalled();
    publishGate.resolve();
    await expect(Promise.all([dispatch, shutdown])).resolves.toEqual([1, undefined]);
    expect(order).toEqual(["publish-complete", "marked-dispatched", "shared-broker-close"]);
  });
});
