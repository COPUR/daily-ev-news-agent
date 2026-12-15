import { Router, type Request } from "express";
import { platformAdminService } from "../services/platformAdmin/index.js";
import { sendError } from "./http.js";

export interface PlatformAdminRouterDependencies {
  authorizeAdmin?: (request: Request) => Promise<unknown>;
}

export function createPlatformAdminRouter(deps: PlatformAdminRouterDependencies = {}) {
  const router = Router();
  const service = platformAdminService();
  const authorizeSecretAdminAccess = deps.authorizeAdmin ?? ((request: Request) => service.authorizeSecretAdminAccess(request));

  router.post("/authenticate", async (request, reply) => {
    try {
      reply.json(await service.authenticate(request.body?.username, request.body?.password, request));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/logout", async (request, reply) => {
    try {
      reply.json(await service.logout(request));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/business", async (request, reply) => {
    try {
      reply.json(await service.authorizeBusinessRequest(request));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/system/setup-readiness", async (_, reply) => {
    try {
      reply.json(await service.publicSetupReadiness());
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/auth/policy", async (request, reply) => {
    try {
      await authorizeSecretAdminAccess(request);
      reply.json(service.authTokenSessionPolicy());
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/scheduler/jobs", async (request, reply) => {
    try {
      await authorizeSecretAdminAccess(request);
      reply.json(service.listSchedulerJobsOverview());
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.put("/scheduler/jobs/:jobId", async (request, reply) => {
    try {
      await authorizeSecretAdminAccess(request);
      reply.json(service.updateSchedulerJob({
        jobIdRaw: request.params.jobId,
        expressionRaw: (request.body as any)?.expression,
        enabledRaw: (request.body as any)?.enabled,
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/scheduler/jobs/:jobId/run", async (request, reply) => {
    try {
      await authorizeSecretAdminAccess(request);
      reply.json(await service.runSchedulerJob({ jobIdRaw: request.params.jobId }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/system/config", async (request, reply) => {
    try {
      await authorizeSecretAdminAccess(request);
      reply.json(service.listConfig());
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.put("/system/config/:key", async (request, reply) => {
    try {
      await authorizeSecretAdminAccess(request);
      reply.json(service.updateConfig(request.params.key, request.body?.value));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/system/secrets", async (request, reply) => {
    try {
      await authorizeSecretAdminAccess(request);
      reply.json(await service.listSecrets());
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.put("/system/secrets/:key", async (request, reply) => {
    try {
      await authorizeSecretAdminAccess(request);
      reply.json(await service.setSecret(request.params.key, request.body?.value));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.delete("/system/secrets/:key", async (request, reply) => {
    try {
      await authorizeSecretAdminAccess(request);
      reply.json(await service.clearSecret(request.params.key));
    } catch (error) {
      sendError(reply, error);
    }
  });

  return router;
}
