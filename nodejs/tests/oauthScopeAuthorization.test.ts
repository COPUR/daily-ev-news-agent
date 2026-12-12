import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_OAUTH_ROUTE_SCOPE_POLICY,
  createOAuthScopeAuthorizationMiddleware,
  requiredOAuthScopesForRequest,
  type OAuthRouteScopePolicy,
} from "../src/security/oauthDpop.js";
import { mountApiRouterWithRootCompatibility } from "../src/routes/apiMount.js";

const policy: OAuthRouteScopePolicy = {
  newsWriteScope: "test:news-write",
  sourcesManageScope: "test:sources-manage",
  cpoManageScope: "test:cpo-manage",
  pipelineOperateScope: "test:pipeline-operate",
  catalogManageScope: "test:catalog-manage",
  schedulerManageScope: "test:scheduler-manage",
  systemOperationsScope: "test:system-operations",
  systemConfigScope: "test:system-config",
  systemSecretsScope: "test:system-secrets",
};

describe("OAuth route scope policy", () => {
  it("publishes explicit, stable default scope names", () => {
    expect(DEFAULT_OAUTH_ROUTE_SCOPE_POLICY).toEqual({
      newsWriteScope: "news:write",
      sourcesManageScope: "sources:manage",
      cpoManageScope: "cpo:manage",
      pipelineOperateScope: "pipeline:operate",
      catalogManageScope: "catalog:manage",
      schedulerManageScope: "scheduler:manage",
      systemOperationsScope: "system:operations",
      systemConfigScope: "system:config",
      systemSecretsScope: "system:secrets",
    });
  });

  it.each([
    ["GET", "/api/articles/page", []],
    ["HEAD", "/sources", []],
    ["PATCH", "/api/articles/123/status", [policy.newsWriteScope]],
    ["POST", "/newsletter/documents/123/save-draft", [policy.newsWriteScope]],
    ["POST", "/api/sources", [policy.sourcesManageScope]],
    ["PATCH", "/api/scraper-improvements/proposals/123/decision", [policy.sourcesManageScope]],
    ["PUT", "/api/cpo-pricing-engine/source-configs/acme", [policy.cpoManageScope]],
    ["GET", "/api/cpo-pricing-engine/source-configs", [policy.cpoManageScope]],
    ["GET", "/api/cpo-pricing-engine/scaling", [policy.pipelineOperateScope]],
    ["POST", "/api/pipeline/run", [policy.pipelineOperateScope]],
    ["GET", "/api/pipeline/runs/123/trace", [policy.pipelineOperateScope]],
    ["GET", "/media-pipeline/runs", [policy.pipelineOperateScope]],
    ["POST", "/api/media-pipeline/runs", [policy.pipelineOperateScope]],
    ["POST", "/cpo-pricing-engine/pipeline/sources/run", [policy.pipelineOperateScope]],
    ["GET", "/cpo-pricing-engine/pipeline/sources/plan", [policy.pipelineOperateScope]],
    ["GET", "/api/system/logs/recent", [policy.pipelineOperateScope]],
    ["GET", "/api/x/preview", [policy.sourcesManageScope]],
    ["POST", "/x/api-request", [policy.sourcesManageScope]],
    ["GET", "/api/catalog/health", [policy.catalogManageScope]],
    ["POST", "/catalog/imports", [policy.catalogManageScope]],
    ["GET", "/api/scheduler/jobs", [policy.schedulerManageScope]],
    ["PUT", "/scheduler/jobs/ingest", [policy.schedulerManageScope]],
    ["GET", "/api/health/verbose", [policy.systemOperationsScope]],
    ["GET", "/metrics", [policy.systemOperationsScope]],
    ["GET", "/system/metrics", [policy.systemOperationsScope]],
    ["GET", "/api/system/recovery", [policy.systemOperationsScope]],
    ["GET", "/api/system/config", [policy.systemConfigScope]],
    ["PUT", "/system/config/LOG_LEVEL", [policy.systemConfigScope]],
    ["GET", "/api/auth/policy", [policy.systemConfigScope]],
    ["GET", "/api/system/secrets", [policy.systemSecretsScope]],
    ["GET", "/API/SYSTEM/SECRETS", [policy.systemSecretsScope]],
    ["DELETE", "/system/secrets/X_API_KEY", [policy.systemSecretsScope]],
    ["GET", "/api/oauth/x/status", [policy.systemSecretsScope]],
    ["POST", "/oauth/x/connect", [policy.systemSecretsScope]],
    ["POST", "/sources-archive", [policy.newsWriteScope]],
    ["POST", "/authenticate", []],
    ["POST", "/logout", []],
    ["OPTIONS", "/api/system/secrets", []],
    ["GET", "/METRICS///?format=prometheus", [policy.systemOperationsScope]],
    ["GET", "/API/METRICS///", [policy.systemOperationsScope]],
    ["GET", "/HEALTH/VERBOSE/", [policy.systemOperationsScope]],
    ["GET", "/API/HEALTH/VERBOSE///", [policy.systemOperationsScope]],
    ["GET", "/SYSTEM/METRICS/", [policy.systemOperationsScope]],
    ["GET", "/API/SYSTEM/RECOVERY///", [policy.systemOperationsScope]],
    ["GET", "/AUTH/POLICY/", [policy.systemConfigScope]],
    ["GET", "/API/AUTH/POLICY///", [policy.systemConfigScope]],
    ["GET", "/CPO-PRICING-ENGINE/SCALING/", [policy.pipelineOperateScope]],
    ["GET", "/API/CPO-PRICING-ENGINE/SCALING///", [policy.pipelineOperateScope]],
    ["GET", "/X/PREVIEW/", [policy.sourcesManageScope]],
    ["GET", "/API/X/PREVIEW///", [policy.sourcesManageScope]],
    ["POST", "/X/API-REQUEST/", [policy.sourcesManageScope]],
    ["POST", "/API/X/API-REQUEST///", [policy.sourcesManageScope]],
  ])("maps %s %s to its exact route scopes", (method, path, expected) => {
    expect(requiredOAuthScopesForRequest(method, path, policy)).toEqual(expected);
  });

  function appWithScopes(scopes: string[] | null, handler = vi.fn()) {
    const app = express();
    if (scopes) {
      app.use((incoming, _reply, next) => {
        incoming.oauth = {
          subject: "operator-1",
          clientId: "dashboard",
          scopes,
          tokenIssuedAt: 1,
          tokenExpiresAt: 4_102_444_800,
          cnfJkt: "proof-thumbprint",
        };
        next();
      });
    }
    app.use(createOAuthScopeAuthorizationMiddleware({ enabled: true, policy }));
    app.put("/sources/123", (_incoming, reply) => {
      handler();
      reply.status(204).end();
    });
    app.post("/newsletter/documents/123/save-draft", (_incoming, reply) => {
      handler();
      reply.status(204).end();
    });
    app.get("/system/secrets", (_incoming, reply) => {
      handler();
      reply.status(204).end();
    });
    app.get("/articles/page", (_incoming, reply) => {
      handler();
      reply.status(204).end();
    });
    return { app, handler };
  }

  function mountedAppWithScopes(scopes: string[]) {
    const app = express();
    const router = express.Router();
    const handler = vi.fn();
    app.use((incoming, _reply, next) => {
      incoming.oauth = {
        subject: "operator-1",
        clientId: "dashboard",
        scopes,
        tokenIssuedAt: 1,
        tokenExpiresAt: 4_102_444_800,
        cnfJkt: "proof-thumbprint",
      };
      next();
    });
    router.use(createOAuthScopeAuthorizationMiddleware({ enabled: true, policy }));
    router.use((_incoming, reply) => {
      handler();
      reply.status(204).end();
    });
    mountApiRouterWithRootCompatibility(app, router);
    return { app, handler };
  }

  it.each([
    ["GET", "/metrics/", policy.systemOperationsScope],
    ["GET", "/api/METRICS///", policy.systemOperationsScope],
    ["GET", "/health/verbose/", policy.systemOperationsScope],
    ["GET", "/api/HEALTH/VERBOSE///", policy.systemOperationsScope],
    ["GET", "/system/metrics/", policy.systemOperationsScope],
    ["GET", "/api/SYSTEM/RECOVERY///", policy.systemOperationsScope],
    ["GET", "/auth/policy/", policy.systemConfigScope],
    ["GET", "/api/AUTH/POLICY///", policy.systemConfigScope],
    ["GET", "/cpo-pricing-engine/scaling/", policy.pipelineOperateScope],
    ["GET", "/api/CPO-PRICING-ENGINE/SCALING///", policy.pipelineOperateScope],
    ["GET", "/x/preview/", policy.sourcesManageScope],
    ["GET", "/api/X/PREVIEW///", policy.sourcesManageScope],
    ["POST", "/x/api-request/", policy.sourcesManageScope],
    ["POST", "/api/X/API-REQUEST///", policy.sourcesManageScope],
  ])("enforces %s %s through the mounted root/API router", async (method, path, requiredScope) => {
    const denied = mountedAppWithScopes(["news:read"]);
    const deniedResponse = await request(denied.app)[method.toLowerCase() as "get" | "post"](path);
    expect(deniedResponse.status).toBe(403);
    expect(deniedResponse.body).toMatchObject({ code: "insufficient_scope" });
    expect(denied.handler).not.toHaveBeenCalled();

    const allowed = mountedAppWithScopes(["news:read", requiredScope]);
    const allowedResponse = await request(allowed.app)[method.toLowerCase() as "get" | "post"](path);
    expect(allowedResponse.status).toBe(204);
    expect(allowed.handler).toHaveBeenCalledOnce();
  });

  it("rejects a request when the DPoP layer did not establish OAuth context", async () => {
    const { app, handler } = appWithScopes(null);
    const response = await request(app).put("/sources/123");

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ code: "invalid_token", detail: "Authenticated OAuth context is required" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("denies a source mutation to a token with only the global read scope", async () => {
    const { app, handler } = appWithScopes(["news:read"]);
    const response = await request(app).put("/sources/123");

    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      code: "insufficient_scope",
      detail: `Missing required scopes: ${policy.sourcesManageScope}`,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("uses a category scope instead of also requiring generic news write", async () => {
    const { app, handler } = appWithScopes(["news:read", policy.sourcesManageScope]);
    const response = await request(app).put("/sources/123");

    expect(response.status).toBe(204);
    expect(handler).toHaveBeenCalledOnce();
  });

  it("does not let generic editorial write access read system secrets", async () => {
    const { app, handler } = appWithScopes(["news:read", policy.newsWriteScope]);
    const response = await request(app).get("/SYSTEM/SECRETS");

    expect(response.status).toBe(403);
    expect(response.body.code).toBe("insufficient_scope");
    expect(handler).not.toHaveBeenCalled();
  });

  it("sanitizes and caps insufficient-scope challenge descriptions", async () => {
    const unsafePolicy = {
      ...policy,
      sourcesManageScope: `scope\"\r\nX-Evil: injected-${"x".repeat(500)}`,
    };
    const app = express();
    app.use((incoming, _reply, next) => {
      incoming.oauth = {
        subject: "operator-1",
        clientId: "dashboard",
        scopes: ["news:read"],
        tokenIssuedAt: 1,
        tokenExpiresAt: 4_102_444_800,
        cnfJkt: "proof-thumbprint",
      };
      next();
    });
    app.use(createOAuthScopeAuthorizationMiddleware({ enabled: true, policy: unsafePolicy }));
    app.put("/sources/123", (_incoming, reply) => reply.status(204).end());

    const response = await request(app).put("/sources/123");

    expect(response.status).toBe(403);
    expect(response.body.detail.length).toBeLessThanOrEqual(240);
    expect(response.body.detail).not.toMatch(/[\r\n"\\]/);
    expect(response.headers["x-evil"]).toBeUndefined();
    expect(response.headers["www-authenticate"].length).toBeLessThan(330);
  });

  it("allows the matching privileged scope and leaves safe reads to the global DPoP policy", async () => {
    const privileged = appWithScopes(["news:read", policy.systemSecretsScope]);
    const safeRead = appWithScopes(["news:read"]);

    expect((await request(privileged.app).get("/system/secrets")).status).toBe(204);
    expect((await request(safeRead.app).get("/articles/page")).status).toBe(204);
  });

  it("maps DEN five-screen workspace and Vault routes to least-privilege OAuth scopes and no-store", async () => {
    const { requiredOAuthScopesForRequest } = await import("../src/security/oauthDpop.js");
    const { requiresNoStoreResponse } = await import("../src/security/httpRequestPolicy.js");

    expect(requiredOAuthScopesForRequest("GET", "/api/vault/providers", policy)).toEqual([policy.systemSecretsScope]);
    expect(requiredOAuthScopesForRequest("PUT", "/api/den/config/schema", policy)).toEqual([policy.systemConfigScope]);
    expect(requiredOAuthScopesForRequest("GET", "/api/den/pipeline/stories", policy)).toEqual([policy.pipelineOperateScope]);
    expect(requiredOAuthScopesForRequest("GET", "/api/media/video/vid_1", policy)).toEqual([policy.pipelineOperateScope]);
    expect(requiredOAuthScopesForRequest("POST", "/api/den/x-publishing/approve-and-post-to-x", policy)).toEqual([
      policy.newsWriteScope,
    ]);
    expect(requiresNoStoreResponse("/api/den/config/schema")).toBe(true);
    expect(requiresNoStoreResponse("/api/media/video/vid_1")).toBe(true);
    expect(requiresNoStoreResponse("/api/vault/providers")).toBe(true);
  });
});
