import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalHealthProbeConfig } from "../src/services/health/externalProbes.js";

const ENV_SNAPSHOT: Record<string, string | undefined> = { ...process.env };
const ACTIVE_MOCKS = new Set<string>();

function registerMock(moduleId: string, factory: () => unknown) {
  ACTIVE_MOCKS.add(moduleId);
  vi.doMock(moduleId, factory);
}

function restoreEnvSnapshot() {
  for (const key of Object.keys(process.env)) {
    if (!(key in ENV_SNAPSHOT)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(ENV_SNAPSHOT)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

beforeAll(() => {
  restoreEnvSnapshot();
});

beforeEach(() => {
  restoreEnvSnapshot();
  vi.resetModules();
  process.env.SKIP_DOTENV_LOAD = "true";
  process.env.NODE_ENV = "test";
});

afterEach(() => {
  vi.useRealTimers();
  for (const moduleId of ACTIVE_MOCKS) {
    vi.doUnmock(moduleId);
  }
  ACTIVE_MOCKS.clear();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  restoreEnvSnapshot();
});

afterAll(() => {
  vi.useRealTimers();
  for (const moduleId of ACTIVE_MOCKS) {
    vi.doUnmock(moduleId);
  }
  ACTIVE_MOCKS.clear();
  vi.resetModules();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  restoreEnvSnapshot();
});

describe("editorialHitlRuntime coverage", () => {
  it("validates database handle and replica set policy, then builds and closes runtime", async () => {
    process.env.EDITORIAL_MCP_MONGODB_URI = "mongodb://127.0.0.1:27017/test_db?replicaSet=rs0";
    process.env.MONGODB_REQUIRE_REPLICA_SET = "true";

    const commandMock = vi.fn();
    const mongooseMock: {
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
      connection: { db: { admin: () => { command: typeof commandMock } } | null };
    } = {
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      connection: { db: null },
    };
    const hydrateMock = vi.fn(async () => undefined);

    registerMock("mongoose", () => ({ default: mongooseMock }));
    registerMock("../src/services/runtimeAdmin.js", () => ({
      hydrateRuntimeSecretsFromDb: hydrateMock,
    }));
    registerMock("../src/infrastructure/mongodb/xApprovalRepository.js", () => ({
      MongoXApprovalRepository: class {},
    }));
    registerMock("../src/infrastructure/mongodb/xOAuthRepository.js", () => ({
      MongooseXOAuthRepository: class {},
    }));
    registerMock("../src/infrastructure/x/editorialXPublishingAdapter.js", () => ({
      EditorialXPublishingAdapter: class {},
    }));
    registerMock("../src/infrastructure/x/xdkOAuthProvider.js", () => ({
      XdkOAuthProvider: class {},
    }));

    const { createEditorialHitlRuntime } = await import("../src/editorialMcp/editorialHitlRuntime.js");

    // 1. Missing db handle
    await expect(createEditorialHitlRuntime()).rejects.toThrow("MongoDB connection has no database handle.");

    // 2. Non-replica-set topology rejected
    mongooseMock.connection.db = { admin: () => ({ command: commandMock }) };
    commandMock.mockResolvedValueOnce({});
    await expect(createEditorialHitlRuntime()).rejects.toThrow(
      "MongoDB topology does not satisfy the editorial write policy.",
    );
    expect(mongooseMock.disconnect).toHaveBeenCalledTimes(1);

    // 3. Valid replica set topology succeeds and close() disconnects
    commandMock.mockResolvedValueOnce({ setName: "rs0" });
    const runtime = await createEditorialHitlRuntime();
    expect(hydrateMock).toHaveBeenCalledWith(false, { log: false });
    expect(runtime.service).toBeDefined();
    await runtime.close();
    expect(mongooseMock.disconnect).toHaveBeenCalledTimes(2);
  });

  it("wires stdio transport and shuts down idempotently on stdin end or signals", async () => {
    process.env.MONGODB_REQUIRE_REPLICA_SET = "false";

    const commandMock = vi.fn(async () => ({ setName: "rs0" }));
    const disconnectMock = vi.fn(async () => undefined);
    registerMock("mongoose", () => ({
      default: {
        connect: vi.fn(async () => undefined),
        disconnect: disconnectMock,
        connection: { db: { admin: () => ({ command: commandMock }) } },
      },
    }));
    registerMock("../src/services/runtimeAdmin.js", () => ({
      hydrateRuntimeSecretsFromDb: vi.fn(async () => undefined),
    }));
    registerMock("../src/infrastructure/mongodb/xApprovalRepository.js", () => ({
      MongoXApprovalRepository: class {},
    }));
    registerMock("../src/infrastructure/mongodb/xOAuthRepository.js", () => ({
      MongooseXOAuthRepository: class {},
    }));
    registerMock("../src/infrastructure/x/editorialXPublishingAdapter.js", () => ({
      EditorialXPublishingAdapter: class {},
    }));
    registerMock("../src/infrastructure/x/xdkOAuthProvider.js", () => ({
      XdkOAuthProvider: class {},
    }));

    const connectMock = vi.fn(async () => undefined);
    const closeMock = vi.fn(async () => undefined);
    registerMock("../src/editorialMcp/editorialHitlMcp.js", () => ({
      createEditorialHitlMcpServer: vi.fn(() => ({
        connect: connectMock,
        close: closeMock,
      })),
    }));
    registerMock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
      StdioServerTransport: class {},
    }));

    let stdinEndHandler: (() => void) | undefined;
    vi.spyOn(process.stdin, "once").mockImplementation(((event: string, listener: () => void) => {
      if (event === "end") stdinEndHandler = listener;
      return process.stdin;
    }) as any);
    const processOnceSpy = vi.spyOn(process, "once").mockImplementation((() => process) as any);

    const { runEditorialHitlMcpServer } = await import("../src/editorialMcp/editorialHitlRuntime.js");
    await runEditorialHitlMcpServer();

    expect(connectMock).toHaveBeenCalledOnce();
    expect(processOnceSpy).toHaveBeenCalledWith("SIGINT", expect.any(Function));
    expect(processOnceSpy).toHaveBeenCalledWith("SIGTERM", expect.any(Function));
    expect(stdinEndHandler).toBeTypeOf("function");

    stdinEndHandler!();
    stdinEndHandler!(); // second call is ignored by shuttingDown guard
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closeMock).toHaveBeenCalledOnce();
    expect(disconnectMock).toHaveBeenCalledOnce();
  });
});

describe("editorialHitlHttpRuntime coverage", () => {
  it("validates editorialMcpHttpConfig across invalid and valid environment configurations", async () => {
    const { editorialMcpHttpConfig } = await import("../src/editorialMcp/editorialHitlHttpRuntime.js");

    // Invalid port
    process.env.EDITORIAL_MCP_TENANCY_MODE = "single-tenant";
    process.env.EDITORIAL_MCP_HTTP_PORT = "80";
    process.env.EDITORIAL_MCP_OAUTH_ISSUER = "http://127.0.0.1:8080/realms/ev";
    process.env.EDITORIAL_MCP_OAUTH_AUDIENCE = "daily-ev-api";
    expect(() => editorialMcpHttpConfig()).toThrow("Editorial MCP HTTP port is invalid.");

    // Missing OIDC config
    process.env.EDITORIAL_MCP_HTTP_PORT = "3005";
    delete process.env.EDITORIAL_MCP_OAUTH_ISSUER;
    delete process.env.OAUTH2_ISSUER_URL;
    expect(() => editorialMcpHttpConfig()).toThrow("Editorial MCP HTTP requires OIDC issuer, audience, and JWKS configuration.");

    // Public non-loopback URL with http issuer
    process.env.EDITORIAL_MCP_OAUTH_ISSUER = "http://auth.example.com/realms/ev";
    process.env.EDITORIAL_MCP_OAUTH_AUDIENCE = "daily-ev-api";
    process.env.EDITORIAL_MCP_PUBLIC_URL = "https://mcp.example.com/mcp";
    process.env.EDITORIAL_MCP_HTTP_HOST = "0.0.0.0";
    process.env.EDITORIAL_MCP_TRUSTED_PROXY_CIDRS_CSV = "10.0.0.1/32";
    expect(() => editorialMcpHttpConfig()).toThrow("Public editorial MCP requires an HTTPS OIDC issuer.");

    // Valid loopback config with extra allowed hosts
    process.env.EDITORIAL_MCP_HTTP_HOST = "127.0.0.1";
    process.env.EDITORIAL_MCP_PUBLIC_URL = "http://127.0.0.1:3005/mcp";
    process.env.EDITORIAL_MCP_OAUTH_ISSUER = "http://127.0.0.1:8080/realms/ev";
    process.env.EDITORIAL_MCP_ALLOWED_HOSTS_CSV = "localhost,127.0.0.1";
    delete process.env.EDITORIAL_MCP_TRUSTED_PROXY_CIDRS_CSV;
    const cfg = editorialMcpHttpConfig();
    expect(cfg.port).toBe(3005);
    expect(cfg.jwksUri).toBe("http://127.0.0.1:8080/realms/ev/protocol/openid-connect/certs");
    expect(cfg.allowedHosts).toEqual(["127.0.0.1", "localhost"]);
  });

  it("handles well-known metadata, untrusted proxy, verifier errors, missing identity, capacity/expiry denials, and shutdown", async () => {
    const { createEditorialHitlHttpApplication } = await import("../src/editorialMcp/editorialHitlHttpRuntime.js");
    const { createEditorialMcpSessionPolicy } = await import("../src/editorialMcp/httpSessionRegistry.js");
    const { XApprovalService } = await import("../src/services/xApproval/service.js");

    const approvalService = new XApprovalService({
      findTeslaCandidates: vi.fn(async () => []),
      findByArticle: vi.fn(async () => null),
      createPendingDraft: vi.fn(),
      listDrafts: vi.fn(async () => []),
      findById: vi.fn(async () => null as any),
      decide: vi.fn(),
      activateForPublishing: vi.fn(),
      markPosted: vi.fn(),
      markFailed: vi.fn(),
    });

    const baseConfig = {
      host: "127.0.0.1",
      trustedProxyAddresses: [] as string[],
      tenancyMode: "single-tenant" as const,
      port: 3001,
      publicUrl: new URL("http://127.0.0.1:3001/mcp"),
      issuer: "http://127.0.0.1:8080/realms/test",
      audience: "daily-ev-api",
      jwksUri: "http://127.0.0.1:8080/realms/test/certs",
      jwksJson: "",
      allowedHosts: ["127.0.0.1"],
      sessionPolicy: createEditorialMcpSessionPolicy({
        maxActiveSessions: 2,
        maxSessionsPerPrincipal: 1,
        maxInFlightRequestsPerSession: 2,
        maxInFlightRequestsPerPrincipal: 4,
        idleTtlSeconds: 60,
        absoluteTtlSeconds: 300,
        cleanupIntervalSeconds: 60,
        initializeRateLimitWindowSeconds: 60,
        initializeRateLimitMaxRequests: 1,
        initializeRateLimitBlockSeconds: 60,
        postInitializeRateLimitWindowSeconds: 60,
        postInitializeRateLimitMaxRequests: 20,
        postInitializeRateLimitBlockSeconds: 60,
      }),
    };

    // 1. Untrusted proxy peer rejects with 403
    const untrustedAudits: unknown[] = [];
    const untrustedApp = createEditorialHitlHttpApplication({
      config: { ...baseConfig, trustedProxyAddresses: ["10.99.0.1"] },
      runtime: { service: approvalService },
      verifier: { verifyAccessToken: vi.fn() },
      securityAudit: (ev) => untrustedAudits.push(ev),
    });
    const proxyDenied = await request(untrustedApp.app).get("/health");
    expect(proxyDenied.status).toBe(403);
    expect(proxyDenied.body).toEqual({ error: "Untrusted reverse proxy peer" });
    expect(untrustedAudits[0]).toMatchObject({ reason: "untrusted_proxy", httpStatus: 403 });
    await untrustedApp.close();

    // 2. Main HTTP routes and denials
    const nowMs = Date.now();
    const expiresAtSec = Math.floor(nowMs / 1000) + 120;
    const verifier: OAuthTokenVerifier = {
      verifyAccessToken: vi.fn(async (token: string): Promise<AuthInfo> => {
        if (token === "oauth-err") throw new InvalidTokenError("explicit oauth error");
        if (token === "missing-sub") {
          return { token, clientId: "c1", scopes: ["daily-ev:editorial:read"], expiresAt: expiresAtSec };
        }
        if (token === "expired-req-token") {
          return {
            token,
            clientId: "c1",
            scopes: ["daily-ev:editorial:read"],
            expiresAt: Math.floor(nowMs / 1000) - 10,
            extra: { subject: "user-1" },
          };
        }
        if (token === "user-1") {
          return {
            token,
            clientId: "c1",
            scopes: ["daily-ev:editorial:read"],
            expiresAt: expiresAtSec,
            extra: { subject: "user-1" },
          };
        }
        if (token === "user-2") {
          return {
            token,
            clientId: "c2",
            scopes: ["daily-ev:editorial:read"],
            expiresAt: expiresAtSec,
            extra: { subject: "user-2" },
          };
        }
        if (token === "user-3") {
          return {
            token,
            clientId: "c3",
            scopes: ["daily-ev:editorial:read"],
            expiresAt: expiresAtSec,
            extra: { subject: "user-3" },
          };
        }
        throw new Error("generic verification boom");
      }),
    };

    const app = createEditorialHitlHttpApplication({
      config: baseConfig,
      runtime: { service: approvalService },
      verifier,
      now: () => nowMs,
      // Throw inside securityAudit to verify denial path stays authoritative
      securityAudit: () => { throw new Error("audit sink failed"); },
    });

    const meta1 = await request(app.app).get("/.well-known/oauth-protected-resource");
    expect(meta1.status).toBe(200);
    expect(meta1.body.scopes_supported).toContain("daily-ev:x:publish");

    const meta2 = await request(app.app).get("/.well-known/oauth-protected-resource/mcp");
    expect(meta2.status).toBe(200);
    expect(meta2.body.authorization_servers).toEqual([baseConfig.issuer]);

    // OAuthError from verifier -> 401
    const oauthErrRes = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer oauth-err")
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(oauthErrRes.status).toBe(401);

    // Missing subject -> sessionPrincipal throws -> 500 transport_error
    const missingSubRes = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer missing-sub")
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(missingSubRes.status).toBe(500);

    // Non-initialize without session ID -> 400
    const noInitRes = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer user-1")
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(noInitRes.status).toBe(400);
    expect(noInitRes.body.error.message).toMatch(/Initialize first/);

    // Expired token on initialize -> 401 authorization_invalid
    const expiredInitRes = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer expired-req-token")
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      });
    expect(expiredInitRes.status).toBe(401);

    // Valid initialize for user-1 and user-2 (fills maxActiveSessions=2)
    const initPayload = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    };
    const init1 = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer user-1")
      .set("Accept", "application/json, text/event-stream")
      .send(initPayload);
    expect(init1.status).toBe(200);
    const sid1 = init1.headers["mcp-session-id"];
    expect(sid1).toBeTruthy();

    // 2nd initialize by user-1 hits initialize_rate_limited (max=1) -> 429
    const initRateLimited = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer user-1")
      .set("Accept", "application/json, text/event-stream")
      .send(initPayload);
    expect(initRateLimited.status).toBe(429);
    expect(initRateLimited.headers["retry-after"]).toBeTruthy();

    const init2 = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer user-2")
      .set("Accept", "application/json, text/event-stream")
      .send(initPayload);
    expect(init2.status).toBe(200);

    // user-3 hits global_capacity (maxActiveSessions=2) -> 503
    const globalFull = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer user-3")
      .set("Accept", "application/json, text/event-stream")
      .send(initPayload);
    expect(globalFull.status).toBe(503);

    // Expired request token on existing valid session -> 401 request_token_expired
    const reqExpired = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer expired-req-token")
      .set("Accept", "application/json, text/event-stream")
      .set("mcp-session-id", sid1)
      .send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(reqExpired.status).toBe(401);

    // Unknown JSON-RPC response on existing session -> 400 response_unknown
    const unknownResp = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer user-1")
      .set("Accept", "application/json, text/event-stream")
      .set("mcp-session-id", sid1)
      .send({ jsonrpc: "2.0", id: 999, result: {} });
    expect(unknownResp.status).toBe(400);

    // Shutting down rejects new requests with 503 and close() is idempotent
    await app.close();
    await app.close();
    const afterClose = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer user-1")
      .set("Accept", "application/json, text/event-stream")
      .set("mcp-session-id", sid1)
      .send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
    expect(afterClose.status).toBe(503);
  });

  it("handles transport send rollback and busy/sse capacity denials", async () => {
    const transportEvents: {
      sendShouldThrow?: boolean;
      handleShouldThrow?: boolean;
      holdHandle?: boolean;
      onHandleEntered?: () => void;
      releaseHandle?: () => void;
      lastTransport?: {
        sessionId?: string;
        send: (msg: unknown, opts?: { relatedRequestId?: unknown }) => Promise<void>;
        onclose?: () => void;
      };
    } = {};

    registerMock("@modelcontextprotocol/sdk/server/streamableHttp.js", () => ({
      StreamableHTTPServerTransport: class MockTransport {
        sessionId: string | undefined;
        onclose?: () => void;
        private readonly onInit?: (id: string) => void;
        private readonly gen: () => string;

        constructor(opts: {
          sessionIdGenerator: () => string;
          onsessioninitialized?: (id: string) => void;
        }) {
          this.gen = opts.sessionIdGenerator;
          this.onInit = opts.onsessioninitialized;
          transportEvents.lastTransport = this as any;
        }

        async send() {
          if (transportEvents.sendShouldThrow) throw new Error("sse send failure");
        }

        async handleRequest(_req: unknown, res: { status: (c: number) => { json: (b: unknown) => void } }) {
          if (transportEvents.handleShouldThrow) throw new Error("transport handle failure");
          if (!this.sessionId) {
            this.sessionId = this.gen();
            this.onInit?.(this.sessionId);
          }
          if (transportEvents.holdHandle) {
            transportEvents.onHandleEntered?.();
            await new Promise<void>((resolve) => { transportEvents.releaseHandle = resolve; });
          }
          res.status(200).json({ ok: true });
        }
      },
    }));

    registerMock("../src/editorialMcp/editorialHitlMcp.js", () => ({
      createEditorialHitlMcpServer: vi.fn(() => ({
        connect: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      })),
    }));

    const { createEditorialHitlHttpApplication } = await import("../src/editorialMcp/editorialHitlHttpRuntime.js");
    const { createEditorialMcpSessionPolicy } = await import("../src/editorialMcp/httpSessionRegistry.js");

    const nowMs = Date.now();
    const expiresAtSec = Math.floor(nowMs / 1000) + 120;
    const verifier: OAuthTokenVerifier = {
      verifyAccessToken: vi.fn(async (token: string): Promise<AuthInfo> => ({
        token,
        clientId: "c1",
        scopes: ["daily-ev:editorial:read"],
        expiresAt: expiresAtSec,
        extra: { subject: "operator-1" },
      })),
    };

    const app = createEditorialHitlHttpApplication({
      config: {
        host: "127.0.0.1",
        trustedProxyAddresses: [],
        tenancyMode: "single-tenant",
        port: 3001,
        publicUrl: new URL("http://127.0.0.1:3001/mcp"),
        issuer: "http://127.0.0.1:8080/realms/test",
        audience: "daily-ev-api",
        jwksUri: "http://127.0.0.1:8080/realms/test/certs",
        jwksJson: "",
        allowedHosts: ["127.0.0.1"],
        sessionPolicy: createEditorialMcpSessionPolicy({
          maxActiveSessions: 4,
          maxSessionsPerPrincipal: 2,
          maxInFlightRequestsPerSession: 1,
          maxInFlightRequestsPerPrincipal: 2,
          idleTtlSeconds: 10,
          absoluteTtlSeconds: 300,
          cleanupIntervalSeconds: 60,
          initializeRateLimitWindowSeconds: 60,
          initializeRateLimitMaxRequests: 10,
          initializeRateLimitBlockSeconds: 60,
          postInitializeRateLimitWindowSeconds: 60,
          postInitializeRateLimitMaxRequests: 20,
          postInitializeRateLimitBlockSeconds: 60,
        }),
      },
      runtime: { service: {} as any },
      verifier,
      now: () => nowMs,
    });

    // 1. Initialize failure cleans up createdSession & reservation
    transportEvents.handleShouldThrow = true;
    const initFail = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer tok")
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      });
    expect(initFail.status).toBe(500);
    expect(app.sessions.size).toBe(0);
    expect(app.sessions.pendingSize).toBe(0);

    // 2. Successful init + wrapped transport.send rollback on throw
    transportEvents.handleShouldThrow = false;
    const initOk = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer tok")
      .send({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      });
    expect(initOk.status).toBe(200);
    const sid = transportEvents.lastTransport!.sessionId!;
    expect(app.sessions.size).toBe(1);

    transportEvents.sendShouldThrow = true;
    await expect(transportEvents.lastTransport!.send({
      jsonrpc: "2.0",
      id: 99,
      method: "elicitation/create",
      params: {},
    }, { relatedRequestId: 2 })).rejects.toThrow("sse send failure");
    transportEvents.sendShouldThrow = false;

    // 3. In-flight session capacity & standalone SSE capacity denials
    transportEvents.holdHandle = true;
    let enteredResolve!: () => void;
    let entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    transportEvents.onHandleEntered = enteredResolve;
    const pendingPost = request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer tok")
      .set("mcp-session-id", sid)
      .send({ jsonrpc: "2.0", id: 20, method: "tools/list", params: {} })
      .then((res) => res);
    await entered;
    const busyRes = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer tok")
      .set("mcp-session-id", sid)
      .send({ jsonrpc: "2.0", id: 21, method: "tools/list", params: {} });
    expect(busyRes.status).toBe(429);
    transportEvents.holdHandle = false;
    transportEvents.releaseHandle?.();
    await pendingPost;

    transportEvents.holdHandle = true;
    entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    transportEvents.onHandleEntered = enteredResolve;
    const pendingSse = request(app.app)
      .get("/mcp")
      .set("Authorization", "Bearer tok")
      .set("mcp-session-id", sid)
      .then((res) => res);
    await entered;
    const sseConflict = await request(app.app)
      .get("/mcp")
      .set("Authorization", "Bearer tok")
      .set("mcp-session-id", sid);
    expect(sseConflict.status).toBe(429);
    transportEvents.holdHandle = false;
    transportEvents.releaseHandle?.();
    await pendingSse;

    // 4. transport.onclose removes session
    transportEvents.lastTransport!.onclose?.();
    expect(app.sessions.size).toBe(0);

    await app.close();
  });

  it("evicts expired sessions via cleanupTimer and authorizationExpiryTimer", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    registerMock("@modelcontextprotocol/sdk/server/streamableHttp.js", () => ({
      StreamableHTTPServerTransport: class MockTransport {
        sessionId: string | undefined;
        private readonly onInit?: (id: string) => void;
        private readonly gen: () => string;

        constructor(opts: { sessionIdGenerator: () => string; onsessioninitialized?: (id: string) => void }) {
          this.gen = opts.sessionIdGenerator;
          this.onInit = opts.onsessioninitialized;
        }

        async send() {}

        async handleRequest(_req: unknown, res: { status: (c: number) => { json: (b: unknown) => void } }) {
          if (!this.sessionId) {
            this.sessionId = this.gen();
            this.onInit?.(this.sessionId);
          }
          res.status(200).json({ ok: true });
        }
      },
    }));

    registerMock("../src/editorialMcp/editorialHitlMcp.js", () => ({
      createEditorialHitlMcpServer: vi.fn(() => ({
        connect: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      })),
    }));

    const { createEditorialHitlHttpApplication } = await import("../src/editorialMcp/editorialHitlHttpRuntime.js");
    const { createEditorialMcpSessionPolicy } = await import("../src/editorialMcp/httpSessionRegistry.js");

    let nowMs = Date.now();
    const expiresAtSec = Math.floor(nowMs / 1000) + 120;
    const verifier: OAuthTokenVerifier = {
      verifyAccessToken: vi.fn(async (token: string): Promise<AuthInfo> => ({
        token,
        clientId: "c1",
        scopes: ["daily-ev:editorial:read"],
        expiresAt: expiresAtSec,
        extra: { subject: "operator-1" },
      })),
    };

    const app = createEditorialHitlHttpApplication({
      config: {
        host: "127.0.0.1",
        trustedProxyAddresses: [],
        tenancyMode: "single-tenant",
        port: 3001,
        publicUrl: new URL("http://127.0.0.1:3001/mcp"),
        issuer: "http://127.0.0.1:8080/realms/test",
        audience: "daily-ev-api",
        jwksUri: "http://127.0.0.1:8080/realms/test/certs",
        jwksJson: "",
        allowedHosts: ["127.0.0.1"],
        sessionPolicy: createEditorialMcpSessionPolicy({
          maxActiveSessions: 4,
          maxSessionsPerPrincipal: 2,
          maxInFlightRequestsPerSession: 2,
          maxInFlightRequestsPerPrincipal: 4,
          idleTtlSeconds: 10,
          absoluteTtlSeconds: 300,
          cleanupIntervalSeconds: 5,
          initializeRateLimitWindowSeconds: 60,
          initializeRateLimitMaxRequests: 10,
          initializeRateLimitBlockSeconds: 60,
          postInitializeRateLimitWindowSeconds: 60,
          postInitializeRateLimitMaxRequests: 20,
          postInitializeRateLimitBlockSeconds: 60,
        }),
      },
      runtime: { service: {} as any },
      verifier,
      now: () => nowMs,
    });

    const init1 = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer tok")
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      });
    expect(init1.status).toBe(200);
    expect(app.sessions.size).toBe(1);
    nowMs += 20_000;
    await vi.advanceTimersByTimeAsync(5_500);
    expect(app.sessions.size).toBe(0);

    const init2 = await request(app.app)
      .post("/mcp")
      .set("Authorization", "Bearer tok")
      .send({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      });
    expect(init2.status).toBe(200);
    expect(app.sessions.size).toBe(1);
    await vi.advanceTimersByTimeAsync(125_000);
    expect(app.sessions.size).toBe(0);

    await app.close();
  });

  it("starts and shuts down runEditorialHitlHttpServer using mocked http server and runtime", async () => {
    process.env.EDITORIAL_MCP_TENANCY_MODE = "single-tenant";
    process.env.EDITORIAL_MCP_HTTP_PORT = "3011";
    process.env.EDITORIAL_MCP_HTTP_HOST = "127.0.0.1";
    process.env.EDITORIAL_MCP_PUBLIC_URL = "http://127.0.0.1:3011/mcp";
    process.env.EDITORIAL_MCP_OAUTH_ISSUER = "http://127.0.0.1:8080/realms/ev";
    process.env.EDITORIAL_MCP_OAUTH_AUDIENCE = "daily-ev-api";

    const httpCloseMock = vi.fn((cb: () => void) => cb());
    const httpListenMock = vi.fn((_port: number, _host: string, cb: () => void) => cb());
    registerMock("node:http", () => ({
      default: {
        createServer: vi.fn(() => ({
          once: vi.fn(),
          listen: httpListenMock,
          close: httpCloseMock,
        })),
      },
    }));
    const runtimeCloseMock = vi.fn(async () => undefined);
    registerMock("../src/editorialMcp/editorialHitlRuntime.js", () => ({
      createEditorialHitlRuntime: vi.fn(async () => ({
        service: {},
        close: runtimeCloseMock,
      })),
    }));
    registerMock("../src/infrastructure/security/mcpOidcTokenVerifier.js", () => ({
      McpOidcTokenVerifier: class {},
    }));

    const handlers: Record<string, () => void> = {};
    vi.spyOn(process, "once").mockImplementation(((event: string, fn: () => void) => {
      handlers[event] = fn;
      return process;
    }) as any);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    const { runEditorialHitlHttpServer } = await import("../src/editorialMcp/editorialHitlHttpRuntime.js");
    await runEditorialHitlHttpServer();

    expect(httpListenMock).toHaveBeenCalledWith(3011, "127.0.0.1", expect.any(Function));
    expect(handlers.SIGINT).toBeTypeOf("function");

    handlers.SIGINT();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(httpCloseMock).toHaveBeenCalledOnce();
    expect(runtimeCloseMock).toHaveBeenCalledOnce();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});

describe("scrape and rss connectors coverage", () => {
  it("covers scrape config validation, robots disallow, article date resolution, requirePublishedAt, and partial list failure", async () => {
    const canFetchMock = vi.fn(async () => ({ allowed: true, crawlDelayMs: null, source: "missing" }));
    registerMock("../src/infrastructure/robots/robotsService.js", () => ({
      RobotsService: class {
        canFetch = canFetchMock;
      },
    }));

    const urlRetrievalToolMock = vi.fn();
    const extractUrlsFromHtmlMock = vi.fn(() => []);
    const fetchWebsiteHtmlMock = vi.fn();
    registerMock("../src/services/retrievalTools.js", () => ({
      urlRetrievalTool: urlRetrievalToolMock,
      extractUrlsFromHtml: extractUrlsFromHtmlMock,
      fetchWebsiteHtml: fetchWebsiteHtmlMock,
    }));

    const fetchRssMock = vi.fn();
    registerMock("../src/services/connectors/rss.js", () => ({
      fetchRss: fetchRssMock,
      discoverFeedCandidatesFromHtml: vi.fn(() => ["https://example.com/feed.xml"]),
    }));

    const { fetchScrape, parsePublishedAtFromArticleHtml } = await import("../src/services/connectors/scrape.js");

    // 1. Missing listUrls
    expect(await fetchScrape({}, "Empty Source")).toEqual({
      records: [],
      warnings: [],
      errors: ["Missing listUrls scrape config"],
    });

    // 2. Parse article HTML edge cases (title, modified_time, Chinese numeric date, URL date)
    expect(parsePublishedAtFromArticleHtml(
      "<html><head><meta property='article:modified_time' content='2026年2月12日 14:30'></head></html>",
      "https://example.com/a",
    )?.toISOString()).toBe("2026-02-12T14:30:00.000Z");

    expect(parsePublishedAtFromArticleHtml(
      "<html><body>no meta date</body></html>",
      "https://example.com/news/2026/08/15/story",
    )?.toISOString()).toBe("2026-08-15T00:00:00.000Z");

    // 3. List disallow, blocked article date resolution, robots article disallow, requirePublishedAt skip, and successful resolution
    canFetchMock.mockImplementation(async (url: string) => ({
      allowed: !url.includes("disallowed"),
      crawlDelayMs: null,
      source: "robots",
    }));

    urlRetrievalToolMock
      .mockResolvedValueOnce({
        response: [
          { href: "https://example.com/article/blocked", title: "Blocked", publishedAt: null },
          { href: "https://example.com/article/disallowed", title: "Disallowed", publishedAt: new Date("2026-08-15T00:00:00Z") },
          { href: "https://example.com/article/no-date", title: "No Date", publishedAt: null },
          { href: "https://example.com/article/resolved", title: null, publishedAt: null },
        ],
        url: "https://example.com/list-ok",
        html: "<html></html>",
        blocked: false,
        blockedReason: null,
      })
      .mockResolvedValueOnce({
        response: [],
        url: "https://example.com/list-fail",
        html: "<html></html>",
        blocked: true,
        blockedReason: "status:503",
      });

    fetchWebsiteHtmlMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/blocked")) {
        return { html: null, blocked: true, blockedReason: "status:403", finalUrl: url };
      }
      if (url.endsWith("/no-date")) {
        return { html: "<html><body>no date</body></html>", blocked: false, blockedReason: null, finalUrl: url };
      }
      return {
        html: "<html><head><meta property='og:title' content='Resolved Story - Autohome'><meta name='pubdate' content='2026-08-16T08:00:00Z'></head></html>",
        blocked: false,
        blockedReason: null,
        finalUrl: url,
      };
    });

    fetchRssMock.mockResolvedValue({
      records: [],
      warnings: ["rss_warn"],
      errors: ["rss_err"],
    });

    const result = await fetchScrape({
      listUrls: [
        "https://example.com/disallowed-list",
        "https://example.com/list-ok",
        "https://example.com/list-fail",
      ],
      articleLinkSelectors: ["a.story"],
      allowlist: ["example.com/article"],
      denylist: ["ignore"],
      fallbackSelectors: ["main a"],
      rssFallbackUrls: ["https://example.com/disallowed-rss.xml", "https://example.com/empty.xml"],
      resolveArticleDates: true,
      requirePublishedAt: true,
      articleDateConcurrency: 2,
      stopAfterOutOfRangeStreak: 0,
    }, "Mixed Source");

    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      title: "Resolved Story",
      url: "https://example.com/article/resolved",
    });
    expect(result.warnings).toEqual(expect.arrayContaining([
      "robots_audit:list_disallowed:https://example.com/disallowed-list",
      "article_blocked:https://example.com/article/blocked:status:403",
      "robots_audit:article_disallowed:https://example.com/article/disallowed",
      "published_at_missing:https://example.com/article/no-date",
      "robots_audit:rss_fallback_disallowed:https://example.com/disallowed-rss.xml",
      "scrape_configured_rss_fallback:https://example.com/list-fail:rss_warn",
      "list_url_fallback_used:https://example.com/list-fail",
    ]));
    expect(result.errors).toEqual([
      "scrape_configured_rss_fallback:https://example.com/list-fail:rss_err",
    ]);
  });

  it("covers rss fetchRss parsing, XML sanitization, HTML feed fallback, and InsideEVs malformed entity handling", async () => {
    const secureGetTextMock = vi.fn();
    const canFetchMock = vi.fn(async () => ({ allowed: true }));

    registerMock("../src/infrastructure/http/publicHttpClient.js", () => ({
      SCRAPER_HTTP_RETRY_POLICY: { maxAttempts: 2, retryableStatusCodes: [], terminalStatusCodes: [] },
      secureGetText: secureGetTextMock,
    }));
    registerMock("../src/infrastructure/robots/robotsService.js", () => ({
      RobotsService: class {
        canFetch = canFetchMock;
      },
    }));

    const { fetchRss, canonicalizeKnownRssUrl } = await import("../src/services/connectors/rss.js");

    expect(canonicalizeKnownRssUrl("://bad-url")).toBe("://bad-url");
    expect(await fetchRss({}, "Empty")).toEqual({
      records: [],
      warnings: [],
      errors: ["Missing RSS URL"],
    });

    // 1. Direct XML with BOM, bare '&', missing title, and canonicalized InsideEVs URL
    const rssXml = `\uFEFF<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>EV Feed</title>
        <item>
          <guid>id-1</guid>
          <link>https://insideevs.com/news/1</link>
          <pubDate>Mon, 10 Aug 2026 10:00:00 GMT</pubDate>
          <description>Fast charging &amp; battery news & raw ampersand</description>
        </item>
        <item>
          <title>No Link Item</title>
        </item>
      </channel></rss>`;

    secureGetTextMock.mockImplementationOnce(async (opts: { authorizeUrl?: (u: string) => Promise<unknown> }) => {
      await opts.authorizeUrl?.("https://insideevs.com/rss/articles/all/");
      return {
        body: rssXml,
        contentType: "application/rss+xml",
        finalUrl: "https://insideevs.com/rss/articles/all/",
      };
    });

    const directRes = await fetchRss({ url: "https://insideevs.com/rss/", itemLimit: 5 }, "InsideEVs");
    expect(directRes.errors).toEqual([]);
    expect(directRes.records).toHaveLength(1);
    expect(directRes.records[0]).toMatchObject({
      externalId: "https://insideevs.com/news/1",
      title: "Untitled",
      url: "https://insideevs.com/news/1",
    });
    expect(directRes.sourceConfigUpdates).toEqual({ url: "https://insideevs.com/rss/articles/all/" });

    // 2. HTML response discovers feed candidates -> first fails, second succeeds
    secureGetTextMock
      .mockResolvedValueOnce({
        body: `<!doctype html><html><head>
          <link rel="alternate" type="application/rss+xml" href="/rss/news/all/" />
          <link rel="alternate" type="application/atom+xml" href="/rss/articles/ev/" />
          <link rel="alternate" type="application/rss+xml" href="http://[invalid" />
        </head></html>`,
        contentType: "text/html",
        finalUrl: "https://example.com/news",
      })
      .mockRejectedValueOnce(new Error("candidate 1 dead"))
      .mockResolvedValueOnce({
        body: `<rss version="2.0"><channel><item><title>Discovered</title><link>https://example.com/a1</link></item></channel></rss>`,
        contentType: "application/xml",
        finalUrl: "https://example.com/rss/articles/ev/",
      });

    const htmlFallback = await fetchRss({ url: "https://example.com/news" }, "Example");
    expect(htmlFallback.errors).toEqual([]);
    expect(htmlFallback.warnings).toEqual([
      "RSS fallback used discovered feed URL: https://example.com/rss/articles/ev/",
    ]);
    expect(htmlFallback.sourceConfigUpdates).toEqual({ url: "https://example.com/rss/articles/ev/" });

    // 3. HTML response with no working candidates throws readable RSS error
    secureGetTextMock.mockResolvedValueOnce({
      body: "<html><body>No feed links</body></html>",
      contentType: "text/html",
      finalUrl: "https://example.com/empty",
    });
    const htmlFail = await fetchRss({ url: "https://example.com/empty" }, "EmptySite");
    expect(htmlFail.errors[0]).toContain("HTML endpoint did not expose a readable RSS/Atom feed");

    // 4. InsideEVs recoverable entity parse error branch
    vi.resetModules();
    registerMock("../src/infrastructure/http/publicHttpClient.js", () => ({
      SCRAPER_HTTP_RETRY_POLICY: { maxAttempts: 2, retryableStatusCodes: [], terminalStatusCodes: [] },
      secureGetText: vi.fn(async () => ({
        body: "<rss></rss>",
        contentType: "application/xml",
        finalUrl: "https://insideevs.com/rss/articles/all/",
      })),
    }));
    registerMock("../src/infrastructure/robots/robotsService.js", () => ({
      RobotsService: class {
        canFetch = vi.fn(async () => ({ allowed: true }));
      },
    }));
    registerMock("rss-parser", () => ({
      default: class {
        async parseString() {
          throw new Error("Invalid character in entity name");
        }
      },
    }));
    const { fetchRss: fetchRssWithParserErr } = await import("../src/services/connectors/rss.js");
    const entityErr = await fetchRssWithParserErr({ url: "https://insideevs.com/rss/" }, "InsideEVs");
    expect(entityErr.errors).toEqual([
      "RSS fetch failed for InsideEVs: feed XML remained malformed after sanitization",
    ]);
  });
});

describe("externalProbes coverage", () => {
  const baseConfig: ExternalHealthProbeConfig = {
    llmProvider: "none",
    userAgent: "ProbeTests/1.0\u0007   Extra",
    xaiBaseUrl: "https://api.x.ai/v1",
    localLlmBaseUrl: "",
    ollamaBaseUrl: "",
  };

  it("maps error codes and builds skipped/missing checks accurately", async () => {
    const {
      externalProbeErrorCode,
      externalProbeSkippedChecks,
    } = await import("../src/services/health/externalProbes.js");
    const { PublicHttpPolicyError } = await import("../src/infrastructure/http/publicHttpClient.js");
    const { LlmEndpointPolicyError } = await import("../src/services/llmGateway/endpointPolicy.js");

    expect(externalProbeErrorCode(new LlmEndpointPolicyError("bad"))).toBe("endpoint_policy_rejected");
    expect(externalProbeErrorCode(new PublicHttpPolicyError("egress"))).toBe("public_egress_policy_rejected");
    expect(externalProbeErrorCode({ code: "ETIMEDOUT" })).toBe("endpoint_timeout");
    expect(externalProbeErrorCode({ code: "ECONNREFUSED" })).toBe("endpoint_unavailable");
    expect(externalProbeErrorCode({ code: "OTHER" })).toBe("probe_failed");

    const skipped = externalProbeSkippedChecks({
      ...baseConfig,
      llmProvider: "openai",
      xaiApiKey: "xai-key",
    });
    expect(skipped.find((c) => c.id === "llm.openai")).toMatchObject({
      status: "fail",
      configured: false,
    });
    expect(skipped.find((c) => c.id === "llm.xai")).toMatchObject({
      status: "skip",
      configured: true,
    });
  });

  it("exercises HuggingFace, xAI, X read API, local LLM fallback paths, Ollama, and invalid/non-2xx responses", async () => {
    const { runExternalHealthProbes } = await import("../src/services/health/externalProbes.js");

    const publicTextGetter = vi.fn(async (args: { url: string }) => {
      if (args.url.includes("api.x.ai")) {
        return {
          requestedUrl: args.url,
          finalUrl: args.url,
          statusCode: 200,
          body: JSON.stringify({ data: [{ id: "grok-4" }] }),
          contentType: "application/json",
        };
      }
      if (args.url.includes("huggingface.co")) {
        return {
          requestedUrl: args.url,
          finalUrl: args.url,
          statusCode: 401,
          body: "{}",
          contentType: "application/json",
        };
      }
      if (args.url.includes("api.x.com")) {
        return {
          requestedUrl: args.url,
          finalUrl: args.url,
          statusCode: 200,
          body: "[]", // array JSON triggers invalid_json_response
          contentType: "application/json",
        };
      }
      return {
        requestedUrl: args.url,
        finalUrl: args.url,
        statusCode: 200,
        body: "{bad",
        contentType: "application/json",
      };
    });

    const localCalls: string[] = [];
    const localJsonGetter = vi.fn(async (url: string) => {
      localCalls.push(url);
      if (url.endsWith("/v1/models")) {
        return { status: 404, data: {} };
      }
      if (url.endsWith("/api/tags")) {
        return { status: 200, data: { models: [{ name: "qwen3.8" }] } };
      }
      return { status: 500, data: {} };
    });

    const lookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]) as any;

    const checks = await runExternalHealthProbes({
      ...baseConfig,
      llmProvider: "huggingface",
      openAiApiKey: "openai-cred",
      xaiApiKey: "xai-cred",
      huggingFaceApiKey: "hf-cred",
      localLlmBaseUrl: "http://192.168.1.50:11434",
      ollamaBaseUrl: "http://127.0.0.1:11434/api/chat",
      twitterBearerToken: "x-bearer-cred",
      twitterPostHandle: "@Valid_Handle1",
    }, 2_000, { publicTextGetter, localJsonGetter, lookup });

    expect(checks.find((c) => c.id === "llm.openai")).toMatchObject({
      status: "warn",
      details: { errorCode: "invalid_json_response" },
    });
    expect(checks.find((c) => c.id === "llm.xai")).toMatchObject({
      status: "ok",
      details: { reachable: true, modelsCount: 1 },
    });
    expect(checks.find((c) => c.id === "llm.huggingface")).toMatchObject({
      status: "fail",
      details: { errorCode: "remote_http_4xx" },
    });
    expect(checks.find((c) => c.id === "llm.local")).toMatchObject({
      status: "ok",
      details: { reachable: true, protocol: "ollama", modelsCount: 1 },
    });
    expect(checks.find((c) => c.id === "llm.ollama")).toMatchObject({
      status: "ok",
      details: { reachable: true, modelsCount: 1 },
    });
    expect(checks.find((c) => c.id === "integration.x.read")).toMatchObject({
      status: "warn",
      details: { errorCode: "invalid_json_response" },
    });
    expect(localCalls).toEqual([
      "http://192.168.1.50:11434/v1/models",
      "http://192.168.1.50:11434/api/tags",
      "http://127.0.0.1:11434/api/tags",
    ]);

    // Test remaining localProbeTargets URL suffix variants & invalid local JSON / error paths
    const variantChecks = await runExternalHealthProbes({
      ...baseConfig,
      llmProvider: "local",
      localLlmBaseUrl: "http://192.168.1.50:1234/v1/chat/completions",
      ollamaBaseUrl: "http://127.0.0.1:11434/v1",
      huggingFaceApiKey: "hf-cred",
      twitterBearerToken: "x-bearer",
      twitterPostHandle: "invalid handle with spaces!",
    }, 2_000, {
      lookup,
      publicTextGetter: vi.fn(async (args: { url: string }) => ({
        requestedUrl: args.url,
        finalUrl: args.url,
        statusCode: 200,
        body: JSON.stringify({ ok: true }),
        contentType: "application/json",
      })),
      localJsonGetter: vi.fn(async (url: string) => {
        if (url.includes("/v1/models")) return { status: 200, data: ["not-an-object"] };
        return { status: 502, data: {} };
      }),
    });

    expect(variantChecks.find((c) => c.id === "llm.local")).toMatchObject({
      status: "fail",
      details: { errorCode: "invalid_json_response" },
    });
    expect(variantChecks.find((c) => c.id === "llm.ollama")).toMatchObject({
      status: "warn",
      details: { errorCode: "remote_http_5xx" },
    });
    expect(variantChecks.find((c) => c.id === "llm.huggingface")).toMatchObject({ status: "ok" });
    expect(variantChecks.find((c) => c.id === "integration.x.read")).toMatchObject({ status: "ok" });
  });
});
