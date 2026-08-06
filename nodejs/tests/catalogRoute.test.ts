import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const authorizeRequest = vi.fn();
const reclassifyCategory = vi.fn();

vi.mock("../src/config/env.js", () => ({
  env: { CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH: true },
}));

vi.mock("../src/services/internalAuthBoundary.js", () => ({
  internalAuthBoundary: () => ({ authorizeRequest }),
}));

vi.mock("../src/services/catalog/index.js", () => ({
  catalogService: () => ({
    getOutboxStats: vi.fn(),
    getBrokerOutboxStats: vi.fn(),
    importCatalog: vi.fn(),
    getProduct: vi.fn(),
    reclassifyCategory,
    rollbackMigration: vi.fn(),
  }),
}));

const { createCatalogRouter } = await import("../src/routes/catalog.js");

describe("catalog routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authorizeRequest.mockResolvedValue({ username: "verified-admin" });
    reclassifyCategory.mockResolvedValue({
      runId: "migration-1",
      reused: false,
      status: "applied",
      changedProducts: 1,
    });
  });

  it("uses the authenticated subject instead of a client-supplied migration actor", async () => {
    const app = express();
    app.use(express.json());
    app.use(createCatalogRouter());

    const response = await request(app)
      .post("/catalog/migrations/reclassify")
      .send({
        idempotencyKey: "move-1",
        actorId: "forged-admin",
        fromCategoryCode: "ev",
        toCategoryCode: "battery",
        productIds: ["product-1"],
      });

    expect(response.status).toBe(201);
    expect(reclassifyCategory).toHaveBeenCalledWith(expect.objectContaining({
      actorId: "verified-admin",
      productIds: ["product-1"],
    }));
  });

  it("rejects catalog operations when the internal authorization boundary rejects the request", async () => {
    authorizeRequest.mockRejectedValueOnce(Object.assign(new Error("Unauthorized"), {
      statusCode: 401,
      code: "token_invalid",
    }));
    const app = express();
    app.use(express.json());
    app.use(createCatalogRouter());

    const response = await request(app)
      .get("/catalog/products/product-1");

    expect(response.status).toBe(401);
    expect(reclassifyCategory).not.toHaveBeenCalled();
  });
});
