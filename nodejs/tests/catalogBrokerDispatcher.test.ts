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
});
