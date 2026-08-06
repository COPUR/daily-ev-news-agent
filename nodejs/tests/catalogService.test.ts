import { describe, expect, it, vi } from "vitest";
import type { CatalogPersistencePort, CatalogProductCachePort } from "../src/services/catalog/ports.js";
import { CatalogApplicationService, normalizeCatalogImport } from "../src/services/catalog/service.js";

function persistenceStub(): CatalogPersistencePort {
  const unexpected = async () => {
    throw new Error("unexpected persistence call");
  };
  return {
    importCatalog: unexpected,
    reclassifyCategory: unexpected,
    rollbackMigration: unexpected,
    getProduct: unexpected,
    getOutboxStats: unexpected,
    getBrokerOutboxStats: unexpected,
  };
}

describe("catalog application service", () => {
  it("normalizes an idempotent import and derives a stable payload hash", () => {
    const input = {
      vendorCode: "Acme",
      vendorDisplayName: "Acme Catalog",
      idempotencyKey: "import-2026-08-05",
      items: [
        {
          sku: "SKU-2",
          name: "Second",
          category: { code: "Battery", displayName: "Battery" },
          priceCents: 4200,
          inventory: [{ warehouseCode: "west", quantity: 7 }],
        },
        {
          sku: "SKU-1",
          name: "First",
          category: { code: "Battery", displayName: "Battery" },
          priceCents: 2100,
          inventory: [{ warehouseCode: "east", quantity: 3 }],
        },
      ],
    };
    const reversed = { ...input, items: [...input.items].reverse() };

    const normalized = normalizeCatalogImport(input);
    const normalizedReversed = normalizeCatalogImport(reversed);

    expect(normalized.vendorCode).toBe("acme");
    expect(normalized.items[0].priceCents).toBe(4200n);
    expect(normalized.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(normalized.sourceSha256).toBe(normalizedReversed.sourceSha256);
  });

  it("rejects duplicate SKU and inventory warehouse records before persistence", () => {
    expect(() => normalizeCatalogImport({
      vendorCode: "acme",
      idempotencyKey: "duplicate-sku",
      items: [
        {
          sku: "one",
          name: "One",
          category: { code: "ev" },
          priceCents: 1,
          inventory: [{ warehouseCode: "main", quantity: 1 }],
        },
        {
          sku: "one",
          name: "One again",
          category: { code: "ev" },
          priceCents: 1,
          inventory: [{ warehouseCode: "main", quantity: 1 }],
        },
      ],
    })).toThrow(/Duplicate SKU/i);

    expect(() => normalizeCatalogImport({
      vendorCode: "acme",
      idempotencyKey: "duplicate-warehouse",
      items: [{
        sku: "one",
        name: "One",
        category: { code: "ev" },
        priceCents: 1,
        inventory: [
          { warehouseCode: "main", quantity: 1 },
          { warehouseCode: "main", quantity: 2 },
        ],
      }],
    })).toThrow(/Duplicate warehouseCode/i);
  });

  it("passes only validated catalog and migration commands through the persistence boundary", async () => {
    const persistence = persistenceStub();
    persistence.importCatalog = vi.fn(async () => ({
      importId: "import-1",
      reused: false,
      status: "succeeded",
      createdProducts: 1,
      updatedProducts: 0,
      unchangedProducts: 0,
      outboxEvents: 1,
    }));
    persistence.reclassifyCategory = vi.fn(async () => ({
      runId: "migration-1",
      reused: false,
      status: "applied",
      changedProducts: 1,
    }));
    const service = new CatalogApplicationService(persistence);

    await service.importCatalog({
      vendorCode: "acme",
      idempotencyKey: "import-1",
      items: [{
        sku: "one",
        name: "One",
        category: { code: "ev" },
        priceCents: 1,
        inventory: [{ warehouseCode: "main", quantity: 1 }],
      }],
    });
    await service.reclassifyCategory({
      idempotencyKey: "move-1",
      actorId: "admin-1",
      fromCategoryCode: "ev",
      toCategoryCode: "battery",
      productIds: ["product-1", "product-1"],
    });

    expect(persistence.importCatalog).toHaveBeenCalledTimes(1);
    expect(persistence.reclassifyCategory).toHaveBeenCalledWith(expect.objectContaining({
      productIds: ["product-1"],
      fromCategoryCode: "ev",
      toCategoryCode: "battery",
    }));
  });

  it("uses Redis-style cache-aside reads without allowing cache failures to hide committed data", async () => {
    const persistence = persistenceStub();
    const product = {
      id: "product-1",
      vendorCode: "acme",
      sku: "one",
      categoryCode: "ev",
      name: "One",
      description: null,
      priceCents: "100",
      version: 3,
      inventory: [{ warehouseCode: "main", quantity: "7" }],
      updatedAt: "2026-08-05T00:00:00.000Z",
    };
    persistence.getProduct = vi.fn(async () => product);
    const cache: CatalogProductCachePort = {
      getProduct: vi.fn(async () => null),
      cacheProduct: vi.fn(async () => undefined),
    };
    const service = new CatalogApplicationService(persistence, cache);

    await expect(service.getProduct("product-1")).resolves.toEqual(product);
    expect(persistence.getProduct).toHaveBeenCalledWith("product-1");
    expect(cache.cacheProduct).toHaveBeenCalledWith(product);

    (cache.getProduct as ReturnType<typeof vi.fn>).mockResolvedValueOnce(product);
    await expect(service.getProduct("product-1")).resolves.toEqual(product);
    expect(persistence.getProduct).toHaveBeenCalledTimes(1);

    (cache.getProduct as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("redis unavailable"));
    await expect(service.getProduct("product-1")).resolves.toEqual(product);
    expect(persistence.getProduct).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent cache misses for the same product", async () => {
    const persistence = persistenceStub();
    const product = {
      id: "product-1",
      vendorCode: "acme",
      sku: "one",
      categoryCode: "ev",
      name: "One",
      description: null,
      priceCents: "100",
      version: 3,
      inventory: [{ warehouseCode: "main", quantity: "7" }],
      updatedAt: "2026-08-05T00:00:00.000Z",
    };
    let resolveProduct: ((value: typeof product) => void) | null = null;
    const productLoad = new Promise<typeof product>((resolve) => { resolveProduct = resolve; });
    persistence.getProduct = vi.fn(() => productLoad);
    const cache: CatalogProductCachePort = {
      getProduct: vi.fn(async () => null),
      cacheProduct: vi.fn(async () => undefined),
    };
    const service = new CatalogApplicationService(persistence, cache);

    const first = service.getProduct("product-1");
    const second = service.getProduct("product-1");
    await vi.waitFor(() => expect(persistence.getProduct).toHaveBeenCalledTimes(1));
    resolveProduct?.(product);

    await expect(Promise.all([first, second])).resolves.toEqual([product, product]);
    expect(persistence.getProduct).toHaveBeenCalledTimes(1);
  });
});
