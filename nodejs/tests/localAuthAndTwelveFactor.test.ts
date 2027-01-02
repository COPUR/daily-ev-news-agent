import fs from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dashboardHtml = fs.readFileSync(path.resolve("public/dashboard/index.html"), "utf8");
const dashboardApp = fs.readFileSync(path.resolve("public/dashboard/app.js"), "utf8");
const makeEnvSh = fs.readFileSync(path.resolve("../deploy/local-deliverable/make-env.sh"), "utf8");

describe("local auth unification and twelve-factor config derivation", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.SKIP_DOTENV_LOAD = "true";
    process.env.OAUTH2_DPOP_ENABLED = "false";
    process.env.AUTH_MODE = "local-issuer";
    process.env.PUBLIC_BASE_URL = "http://localhost:18000";
    process.env.HOST_PORT = "18000";
    process.env.APP_PORT = "8000";
    process.env.INTERNAL_AUTH_JWT_SECRET = "test-local-issuer-secret-32-bytes-minimum";
    process.env.INTERNAL_AUTH_USERNAME = "owner";
    process.env.INTERNAL_AUTH_PASSWORD = "test-operator-password-123";
  });

  it("tells unauthenticated dashboard callers to sign in with passkey instead of a misleading Bearer header error", async () => {
    const { parseInternalBearerToken } = await import("../src/services/internalAuth.js");
    const fakeReq = { headers: {} } as any;
    let thrown: Error | null = null;
    try {
      parseInternalBearerToken(fakeReq);
    } catch (err) {
      thrown = err as Error;
    }
    expect(thrown).not.toBeNull();
    expect(thrown!.message.toLowerCase()).toContain("sign in with passkey");
  });

  it("derives canonical dashboard redirect origin from PUBLIC_BASE_URL / HOST_PORT instead of hardcoded 8000", async () => {
    const { canonicalDashboardRedirectUrl } = await import("../src/infrastructure/http/dashboardCanonicalOrigin.js");
    expect(canonicalDashboardRedirectUrl({
      hostname: "127.0.0.1",
      originalUrl: "/dashboard/",
      appPort: 8000,
      publicBaseUrl: "http://localhost:18000",
    } as any)).toBe("http://localhost:18000/dashboard/");
  });

  it("unifies UI and API credentials to Authorization: Bearer JWT and avoids hardcoded 127.0.0.1:8000 callbacks", () => {
    expect(dashboardHtml).not.toContain('value="http://127.0.0.1:8000/oauth/x/callback"');
    expect(dashboardApp).not.toContain('|| "http://127.0.0.1:8000/oauth/x/callback"');
    expect(dashboardApp).toContain("headers.Authorization = `Bearer ${state.internalAuth.token}`");
    expect(makeEnvSh).toContain("HOST_PORT");
    expect(makeEnvSh).toContain("PUBLIC_BASE_URL");
  });

  it("makes PIPELINE_OPERATION_MAX_SOURCES config-driven from environment", async () => {
    process.env.PIPELINE_OPERATION_MAX_SOURCES = "25";
    const { PipelineOperationsService } = await import("../src/services/pipelineOperations/service.js");
    const sources = Array.from({ length: 25 }, (_, i) => ({
      id: `source-${String(i + 1).padStart(2, "0")}`,
      name: `Source ${i + 1}`,
      sourceType: "rss",
    }));
    const repo = {
      listEnabledSources: vi.fn(async () => sources),
      findRun: vi.fn(async () => null),
      policySnapshot: vi.fn(async () => ({ activeCommandId: null, activeRunId: null, latestAcceptedAt: null, acceptedByActorLastHour: 0 })),
      acceptCommand: vi.fn(async () => ({ outcome: "accepted" as const, command: {} as any })),
      findIdempotentCommand: vi.fn(async () => null),
      findCommand: vi.fn(async () => null),
      deliveryStatus: vi.fn(async () => "pending" as const),
      recordRejectedDecision: vi.fn(async () => undefined),
    };
    const svc = new PipelineOperationsService(repo as any, () => new Date("2026-12-05T12:00:00Z"));
    const preview = await svc.preview(
      { actorId: "owner", clientId: "dashboard", scopes: ["pipeline:execute"], tokenId: "jti-1", expiresAt: "2026-12-05T15:00:00Z" },
      { operation: "trigger", idempotencyKey: "cap-env-test-1", reason: "Config cap check" },
    );
    expect(preview.sourceCount).toBe(25);
  });

  it("exposes local OIDC discovery and JWKS and verifies issued RS256 Bearer tokens via local issuer", async () => {
    const localIssuerModule = await import("../src/security/localOidcIssuer.js");
    const issuer = localIssuerModule.createLocalOidcIssuer({
      authMode: "local-issuer",
      nodeEnv: "development",
      publicBaseUrl: "http://localhost:8000",
      audience: "daily-ev-api",
    });

    const app = express();
    app.use(localIssuerModule.createLocalOidcDiscoveryRouter(issuer));
    const server = await new Promise<import("node:http").Server>((resolve) => {
      const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
    });
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const disco = await request(app).get("/.well-known/openid-configuration");
      expect(disco.status).toBe(200);
      expect(disco.body.jwks_uri).toContain("/jwks.json");

      const jwksRes = await request(app).get("/jwks.json");
      expect(jwksRes.status).toBe(200);
      expect(Array.isArray(jwksRes.body.keys)).toBe(true);
      expect(jwksRes.body.keys.length).toBeGreaterThan(0);

      const jwt = await issuer.issueToken({ subject: "owner", scopes: ["news:write", "sources:manage"] });
      const jwks = createRemoteJWKSet(new URL(`${baseUrl}/jwks.json`));
      const verified = await jwtVerify(jwt, jwks, {
        issuer: "http://localhost:8000",
        audience: "daily-ev-api",
      });
      expect(verified.payload.sub).toBe("owner");
    } finally {
      server.close();
    }

    expect(() => localIssuerModule.createLocalOidcIssuer({
      authMode: "local-issuer",
      nodeEnv: "production",
      publicBaseUrl: "https://news.example.com",
      audience: "daily-ev-api",
    })).toThrow();
  });
});
