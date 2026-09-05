import { describe, expect, it, vi } from "vitest";
import type { EventBrokerPublisher, EventBrokerRoutingDecision } from "../src/services/eventing/broker.js";
import { CatalogEventBrokerPublisher } from "../src/services/catalog/brokerPublisher.js";

describe("catalog broker publisher", () => {
  it("wraps a changed product in a stable idempotent canonical event envelope", async () => {
    const broker: EventBrokerPublisher = {
      provider: "kafka",
      connect: vi.fn(async () => undefined),
      checkReadiness: vi.fn(async () => undefined),
      publish: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const decision: EventBrokerRoutingDecision = {
      topic: "catalog.product.changed",
      selectedProvider: "kafka",
      recommendedProvider: "kafka",
      reason: "policy:kafka_for_realtime_streaming_and_replayable_data",
      warning: null,
    };
    const publisher = new CatalogEventBrokerPublisher(() => ({ publisher: broker, decision }));

    await publisher.publish({
      deliveryId: "delivery-1",
      id: "event-1",
      aggregateId: "product-1",
      aggregateVersion: 4,
      eventType: "catalog.product.changed",
      payload: { productId: "product-1", reason: "import_updated" },
      attempts: 1,
      occurredAt: "2026-08-05T00:00:00.000Z",
    });

    expect(broker.connect).toHaveBeenCalledTimes(1);
    expect(broker.publish).toHaveBeenCalledWith(expect.objectContaining({
      topic: "catalog.product.changed",
      key: "product-1",
      headers: expect.objectContaining({
        eventId: "event-1",
        idempotencyKey: "catalog:event-1",
        routingProvider: "kafka",
      }),
      payload: expect.objectContaining({
        eventId: "event-1",
        idempotencyKey: "catalog:event-1",
        aggregateId: "product-1",
        version: 4,
        payload: { productId: "product-1", reason: "import_updated" },
      }),
    }));
  });
});
