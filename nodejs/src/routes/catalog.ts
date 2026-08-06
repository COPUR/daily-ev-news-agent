import { Router, type Request } from "express";
import { env } from "../config/env.js";
import { catalogService } from "../services/catalog/index.js";
import { internalAuthBoundary } from "../services/internalAuthBoundary.js";
import { sendError } from "./http.js";

async function catalogActor(request: Request): Promise<string> {
  if (env.CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH) {
    return (await internalAuthBoundary().authorizeRequest(request)).username;
  }
  const actorId = String(request.header("x-catalog-actor-id") || "").trim();
  if (!actorId) {
    const error = new Error("x-catalog-actor-id is required when catalog admin authentication is disabled.") as Error & { statusCode?: number; code?: string };
    error.statusCode = 401;
    error.code = "catalog_actor_required";
    throw error;
  }
  return actorId;
}

export function createCatalogRouter() {
  const router = Router();

  router.get("/catalog/health", async (_request, reply) => {
    try {
      await catalogActor(_request);
      const service = catalogService();
      const [outbox, brokerOutbox] = await Promise.all([service.getOutboxStats(), service.getBrokerOutboxStats()]);
      reply.json({ service: "catalog", outbox, brokerOutbox });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/catalog/imports", async (request, reply) => {
    try {
      await catalogActor(request);
      const result = await catalogService().importCatalog(request.body as any);
      reply.status(result.reused ? 200 : 201).json(result);
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/catalog/products/:productId", async (request, reply) => {
    try {
      await catalogActor(request);
      const product = await catalogService().getProduct(String(request.params.productId || ""));
      if (!product) {
        reply.status(404).json({ detail: "Catalog product was not found.", code: "catalog_product_not_found" });
        return;
      }
      reply.json(product);
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/catalog/migrations/reclassify", async (request, reply) => {
    try {
      const actorId = await catalogActor(request);
      const result = await catalogService().reclassifyCategory({
        ...(request.body as Record<string, unknown>),
        actorId,
      } as any);
      reply.status(result.reused ? 200 : 201).json(result);
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/catalog/migrations/:runId/rollback", async (request, reply) => {
    try {
      const actorId = await catalogActor(request);
      const result = await catalogService().rollbackMigration(String(request.params.runId || ""), actorId);
      reply.json(result);
    } catch (error) {
      sendError(reply, error);
    }
  });

  return router;
}
