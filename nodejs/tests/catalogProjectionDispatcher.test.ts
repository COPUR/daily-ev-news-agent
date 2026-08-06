import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config/env.js", () => ({
  env: {
    LOG_LEVEL_RESOLVED: "silent",
    CATALOG_PROJECTION_DISPATCHER_ENABLED: true,
    CATALOG_PROJECTION_BATCH_SIZE: 25,
    CATALOG_PROJECTION_CLAIM_TTL_MS: 60_000,
    CATALOG_PROJECTION_POLL_INTERVAL_MS: 2_000,
  },
}));

import type { CatalogProjectionOutboxPort, CatalogProjectionPort } from "../src/services/catalog/ports.js";
import { CatalogProjectionDispatcher } from "../src/services/catalog/projectionDispatcher.js";

function product() {
  return {
    id: "product-1",
    vendorCode: "acme",
    sku: "one",
    categoryCode: "ev",
    name: "One",
    description: null,
    priceCents: "100",
    version: 2,
    inventory: [{ warehouseCode: "main", quantity: "3" }],
    updatedAt: "2026-08-05T00:00:00.000Z",
  };
}

describe("catalog projection dispatcher", () => {
  it("projects only committed claimed events and marks them dispatched", async () => {
    const outbox: CatalogProjectionOutboxPort = {
      claimProjectionEvents: vi.fn(async () => [{
        id: "event-1",
        aggregateId: "product-1",
        aggregateVersion: 2,
        eventType: "catalog.product.changed",
        payloadJson: JSON.stringify({ productId: "product-1" }),
        attempts: 1,
      }]),
      getProduct: vi.fn(async () => product()),
      markProjectionDispatched: vi.fn(async () => undefined),
      markProjectionFailed: vi.fn(async () => undefined),
    };
    const projection: CatalogProjectionPort = {
      projectProduct: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const dispatcher = new CatalogProjectionDispatcher(outbox, projection);

    await expect(dispatcher.dispatchOnce()).resolves.toBe(1);
    expect(projection.projectProduct).toHaveBeenCalledWith(product());
    expect(outbox.markProjectionDispatched).toHaveBeenCalledWith("event-1");
    expect(outbox.markProjectionFailed).not.toHaveBeenCalled();
  });

  it("keeps an event retryable when a downstream projection fails", async () => {
    const outbox: CatalogProjectionOutboxPort = {
      claimProjectionEvents: vi.fn(async () => [{
        id: "event-2",
        aggregateId: "product-1",
        aggregateVersion: 2,
        eventType: "catalog.product.changed",
        payloadJson: JSON.stringify({ productId: "product-1" }),
        attempts: 2,
      }]),
      getProduct: vi.fn(async () => product()),
      markProjectionDispatched: vi.fn(async () => undefined),
      markProjectionFailed: vi.fn(async () => undefined),
    };
    const projection: CatalogProjectionPort = {
      projectProduct: vi.fn(async () => { throw new Error("elasticsearch unavailable"); }),
      close: vi.fn(async () => undefined),
    };
    const dispatcher = new CatalogProjectionDispatcher(outbox, projection);

    await dispatcher.dispatchOnce();
    expect(outbox.markProjectionDispatched).not.toHaveBeenCalled();
    expect(outbox.markProjectionFailed).toHaveBeenCalledWith(
      "event-2",
      expect.stringContaining("elasticsearch unavailable"),
      2_000,
    );
  });
});
