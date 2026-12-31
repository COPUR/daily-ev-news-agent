import { Router, type Request } from "express";
import { newsSourcesService, type NewsSourcesApplicationService } from "../services/newsSources/index.js";
import { platformAdminService } from "../services/platformAdmin/index.js";
import { sendError } from "./http.js";

export interface SourcesRouterDependencies {
  service?: Pick<
    NewsSourcesApplicationService,
    | "buildXApiRequest"
    | "listTaxonomyPacks"
    | "listSources"
    | "listSourcesPage"
    | "getSourcesHealth"
    | "testScrape"
    | "createSource"
    | "updateSource"
    | "previewXSources"
    | "toggleSource"
    | "deleteSource"
  >;
  authorizeSourceMutation?: (request: Request) => Promise<unknown>;
}

export function createSourcesRouter(dependencies: SourcesRouterDependencies = {}) {
  const router = Router();
  const resolveService = () => dependencies.service ?? newsSourcesService();
  const authorizeSourceMutation = dependencies.authorizeSourceMutation
    ?? ((request: Request) => platformAdminService().authorizeSecretAdminAccess(request));

  router.post("/x/api-request", async (request, reply) => {
    try {
      await authorizeSourceMutation(request);
      reply.json(resolveService().buildXApiRequest((request.body ?? {}) as Record<string, unknown>));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/sources", async (request, reply) => {
    reply.json(await resolveService().listSources(request.query.sourceType));
  });

  router.get("/sources/page", async (request, reply) => {
    reply.json(await resolveService().listSourcesPage({
      limit: request.query.limit,
      offset: request.query.offset,
      sourceType: request.query.sourceType,
      sortBy: request.query.sortBy,
      sortDir: request.query.sortDir,
    }));
  });

  router.get("/sources/health", async (request, reply) => {
    reply.json(await resolveService().getSourcesHealth({
      window: request.query.window,
      sinceHours: request.query.sinceHours,
      includeDisabled: request.query.includeDisabled,
      sourceIds: request.query.sourceIds,
    }));
  });

  router.get("/taxonomy/packs", (_request, reply) => {
    reply.json(resolveService().listTaxonomyPacks());
  });

  router.post("/sources/test-scrape", async (request, reply) => {
    try {
      await authorizeSourceMutation(request);
      reply.json(await resolveService().testScrape((request.body ?? {}) as Record<string, unknown>));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/sources", async (request, reply) => {
    try {
      await authorizeSourceMutation(request);
      reply.json(await resolveService().createSource((request.body ?? {}) as Record<string, any>));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.put("/sources/:sourceId", async (request, reply) => {
    try {
      await authorizeSourceMutation(request);
      reply.json(await resolveService().updateSource(String(request.params.sourceId), (request.body ?? {}) as Record<string, any>));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/x/preview", async (request, reply) => {
    reply.json(await resolveService().previewXSources({
      limit: request.query.limit,
      perUser: request.query.perUser,
    }));
  });

  router.post("/sources/:sourceId/toggle", async (request, reply) => {
    try {
      await authorizeSourceMutation(request);
      reply.json(await resolveService().toggleSource(String(request.params.sourceId), request.query.enabled));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.delete("/sources/:sourceId", async (request, reply) => {
    try {
      await authorizeSourceMutation(request);
      reply.json(await resolveService().deleteSource(String(request.params.sourceId)));
    } catch (error) {
      sendError(reply, error);
    }
  });

  return router;
}
