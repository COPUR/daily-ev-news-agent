import http from "node:http";
import type { AddressInfo } from "node:net";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditorialHitlHttpApplication } from "../src/editorialMcp/editorialHitlHttpRuntime.js";
import type { EditorialMcpSessionAuditEvent } from "../src/editorialMcp/editorialHitlHttpRuntime.js";
import { createEditorialMcpSessionPolicy } from "../src/editorialMcp/httpSessionRegistry.js";
import type { EditorialMcpSessionPolicyInput } from "../src/editorialMcp/httpSessionRegistry.js";
import { XApprovalService } from "../src/services/xApproval/service.js";

const scopes = {
  read: "daily-ev:editorial:read",
  review: "daily-ev:editorial:review",
  publish: "daily-ev:x:publish",
} as const;

const pendingDraft = {
  id: "11111111-1111-4111-8111-111111111111",
  articleId: "6a76dbc02ddfad953f72af1e",
  language: "tr" as const,
  sourceTitle: "Bounded evidence",
  sourceUrl: "https://example.com/evidence",
  sourcePublishedAt: "2026-09-05T07:00:00.000Z",
  rewrittenText: "Onay bekleyen güvenli taslak. https://example.com/evidence",
  mediaUrl: null,
  agentProvider: "mcp_sampling",
  agentModel: "qwen3.8:latest",
  agentMode: "text",
  contentHash: "a".repeat(64),
  status: "pending_approval" as const,
  xPostId: null,
  xPostUrl: null,
  postedAt: null,
  createdAt: "2026-09-05T07:00:00.000Z",
  updatedAt: "2026-09-05T07:00:00.000Z",
};

function service(): XApprovalService {
  return new XApprovalService({
    findTeslaCandidates: vi.fn(async () => []),
    findByArticle: vi.fn(async () => null),
    createPendingDraft: vi.fn(),
    listDrafts: vi.fn(async () => [pendingDraft]),
    findById: vi.fn(async () => pendingDraft),
    decide: vi.fn(),
    activateForPublishing: vi.fn(),
    markPosted: vi.fn(),
    markFailed: vi.fn(),
  });
}

function verifier(expiresAt: number): OAuthTokenVerifier {
  const auth = (token: string, tokenScopes: string[]): AuthInfo => ({
    token,
    clientId: "editorial-http-test",
    scopes: tokenScopes,
    expiresAt,
    extra: { subject: "operator-42" },
  });
  return {
    verifyAccessToken: vi.fn(async (token: string) => {
      if (token === "read-token") return auth(token, [scopes.read]);
      if (token === "full-token") return auth(token, Object.values(scopes));
      if (token === "other-token") return {
        ...auth(token, [scopes.read]),
        extra: { subject: "operator-other" },
      };
      throw new Error("invalid token");
    }),
  };
}

function requestHeaders(token: string, sessionId?: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-11-25" } : {}),
  };
}

async function postJson(url: string, token: string, body: unknown, sessionId?: string): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: requestHeaders(token, sessionId),
    body: JSON.stringify(body),
  });
}

function initializeRequest(id = 1) {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: { elicitation: { form: {} } },
      clientInfo: { name: "http-security-test", version: "1.0.0" },
    },
  };
}

class SseMessages {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private readonly queued: unknown[] = [];

  constructor(body: ReadableStream<Uint8Array> | null) {
    if (!body) throw new Error("SSE response body is missing");
    this.reader = body.getReader();
  }

  async until(predicate: (message: any) => boolean, timeoutMs = 3_000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const queuedIndex = this.queued.findIndex(predicate);
      if (queuedIndex >= 0) return this.queued.splice(queuedIndex, 1)[0];
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Timed out waiting for SSE JSON-RPC message");
      const result = await Promise.race([
        this.reader.read(),
        new Promise<never>((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Timed out waiting for SSE data")), remaining);
          timer.unref();
        }),
      ]);
      if (result.done) throw new Error("SSE stream ended before the expected message");
      this.buffer += this.decoder.decode(result.value, { stream: true });
      for (;;) {
        const boundary = this.buffer.indexOf("\n\n");
        if (boundary < 0) break;
        const event = this.buffer.slice(0, boundary);
        this.buffer = this.buffer.slice(boundary + 2);
        const data = event.split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) this.queued.push(JSON.parse(data));
      }
    }
  }
}

describe("editorial MCP Streamable HTTP authorization and load boundary", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  async function fixture(
    now: { value: number },
    expiresAt: number,
    policyOverrides: Partial<EditorialMcpSessionPolicyInput> = {},
  ) {
    const auditEvents: EditorialMcpSessionAuditEvent[] = [];
    const approvalService = service();
    const config = {
      host: "127.0.0.1",
      trustedProxyAddresses: [],
      tenancyMode: "single-tenant" as const,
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
        maxInFlightRequestsPerSession: 4,
        maxInFlightRequestsPerPrincipal: 8,
        idleTtlSeconds: 60,
        absoluteTtlSeconds: 300,
        cleanupIntervalSeconds: 60,
        initializeRateLimitWindowSeconds: 60,
        initializeRateLimitMaxRequests: 10,
        initializeRateLimitBlockSeconds: 60,
        postInitializeRateLimitWindowSeconds: 60,
        postInitializeRateLimitMaxRequests: 30,
        postInitializeRateLimitBlockSeconds: 60,
        ...policyOverrides,
      }),
    };
    const application = createEditorialHitlHttpApplication({
      config,
      runtime: { service: approvalService },
      verifier: verifier(expiresAt),
      now: () => now.value,
      securityAudit: (event) => auditEvents.push(event),
    });
    const server = http.createServer(application.app);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${address.port}/mcp`;
    cleanups.push(async () => {
      await application.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return { application, approvalService, auditEvents, url };
  }

  it("returns only a non-cacheable public liveness response", async () => {
    const startedAtMs = Date.now();
    const now = { value: startedAtMs };
    const { url } = await fixture(now, Math.floor(startedAtMs / 1000) + 60);

    const response = await fetch(url.replace(/\/mcp$/, "/health"));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("audits missing and invalid bearer credentials without recording credential material", async () => {
    const startedAtMs = Date.now();
    const now = { value: startedAtMs };
    const { auditEvents, url } = await fixture(now, Math.floor(startedAtMs / 1000) + 60);

    const missing = await fetch(url, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(initializeRequest()),
    });
    expect(missing.status).toBe(401);

    const invalid = await postJson(url, "credential-that-must-not-be-logged", initializeRequest(2));
    expect(invalid.status).toBe(401);

    expect(auditEvents).toEqual([
      expect.objectContaining({ reason: "authorization_invalid", requestMethod: "POST", httpStatus: 401 }),
      expect.objectContaining({ reason: "authorization_invalid", requestMethod: "POST", httpStatus: 401 }),
    ]);
    expect(JSON.stringify(auditEvents)).not.toContain("credential-that-must-not-be-logged");
  });

  it("audits and rejects malformed authenticated JSON-RPC envelopes", async () => {
    const startedAtMs = Date.now();
    const now = { value: startedAtMs };
    const { auditEvents, url } = await fixture(now, Math.floor(startedAtMs / 1000) + 60);

    const response = await postJson(url, "read-token", { jsonrpc: "2.0", id: 1, params: {} });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { message: expect.stringMatching(/invalid JSON-RPC/i) } });
    expect(auditEvents).toContainEqual(expect.objectContaining({
      reason: "malformed_transport",
      requestMethod: "POST",
      httpStatus: 400,
    }));
  });

  it("rejects JSON-RPC batches before one HTTP lease can fan out into many requests", async () => {
    const startedAtMs = Date.now();
    const now = { value: startedAtMs };
    const { auditEvents, url } = await fixture(now, Math.floor(startedAtMs / 1000) + 60);
    const initialization = await postJson(url, "read-token", initializeRequest());
    const sessionId = initialization.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    await initialization.body?.cancel();

    const batch = await postJson(url, "read-token", [
      { jsonrpc: "2.0", id: 20, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 21, method: "tools/list", params: {} },
    ], sessionId!);

    expect(batch.status).toBe(400);
    expect(await batch.json()).toMatchObject({
      error: { message: expect.stringMatching(/batch requests are not supported/i) },
    });
    expect(auditEvents).toContainEqual(expect.objectContaining({
      reason: "batch_not_supported",
      requestMethod: "POST",
      httpStatus: 400,
    }));

    const ordinary = await postJson(url, "read-token", {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/list",
      params: {},
    }, sessionId!);
    expect(ordinary.status).toBe(200);
    await ordinary.body?.cancel();
  });

  it("audits invalid and oversized JSON before bearer or transport dispatch", async () => {
    const startedAtMs = Date.now();
    const now = { value: startedAtMs };
    const { auditEvents, url } = await fixture(now, Math.floor(startedAtMs / 1000) + 60);

    const malformed = await fetch(url, {
      method: "POST",
      headers: requestHeaders("read-token"),
      body: "{",
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: { message: expect.stringMatching(/invalid JSON body/i) } });

    const oversized = await fetch(url, {
      method: "POST",
      headers: requestHeaders("read-token"),
      body: JSON.stringify({ padding: "x".repeat(270 * 1024) }),
    });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({ error: { message: expect.stringMatching(/exceeds 256kb/i) } });

    expect(auditEvents).toContainEqual(expect.objectContaining({
      reason: "malformed_transport",
      requestMethod: "POST",
      httpStatus: 400,
    }));
    expect(auditEvents).toContainEqual(expect.objectContaining({
      reason: "request_too_large",
      requestMethod: "POST",
      httpStatus: 413,
    }));
  });

  it("rejects scope elevation on a read-only session and requires re-initialization at its token expiry", async () => {
    const startedAtMs = Date.now();
    const expiresAt = Math.floor(startedAtMs / 1000) + 60;
    const now = { value: startedAtMs };
    const { application, auditEvents, url } = await fixture(now, expiresAt);
    const initialization = await postJson(url, "read-token", initializeRequest());
    expect(initialization.status).toBe(200);
    const sessionId = initialization.headers.get("mcp-session-id");
    expect(sessionId).toMatch(/^[a-zA-Z0-9_-]{16,128}$/);
    await initialization.body?.cancel();

    const elevated = await postJson(url, "full-token", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    }, sessionId!);
    expect(elevated.status).toBe(403);
    expect(await elevated.json()).toMatchObject({
      error: { message: expect.stringMatching(/scope elevation requires re-initialization/i) },
    });
    expect(auditEvents).toContainEqual({
      component: "editorial_mcp_http",
      decision: "deny",
      reason: "scope_elevation",
      requestMethod: "POST",
      httpStatus: 403,
    });

    now.value = expiresAt * 1000;
    const expired = await postJson(url, "read-token", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
      params: {},
    }, sessionId!);
    expect(expired.status).toBe(401);
    expect(expired.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(application.sessions.size).toBe(0);
    expect(auditEvents).toContainEqual(expect.objectContaining({ reason: "expired_session", httpStatus: 401 }));
    expect(JSON.stringify(auditEvents)).not.toContain(sessionId);
    expect(JSON.stringify(auditEvents)).not.toContain("read-token");
    expect(JSON.stringify(auditEvents)).not.toContain("operator-42");
  });

  it("audits malformed and unknown sessions with bounded categorical fields only", async () => {
    const startedAtMs = Date.now();
    const now = { value: startedAtMs };
    const { auditEvents, url } = await fixture(now, Math.floor(startedAtMs / 1000) + 60);
    const attackerValue = "attacker-session-value-that-must-not-be-logged!";
    const malformed = await postJson(url, "read-token", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }, attackerValue);
    expect(malformed.status).toBe(400);

    const unknownId = "unknown_session_123456789";
    const unknown = await postJson(url, "read-token", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    }, unknownId);
    expect(unknown.status).toBe(404);

    const initialized = await postJson(url, "read-token", initializeRequest(3));
    const liveSessionId = initialized.headers.get("mcp-session-id");
    expect(liveSessionId).toBeTruthy();
    await initialized.body?.cancel();
    const mismatched = await postJson(url, "other-token", {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/list",
      params: {},
    }, liveSessionId!);
    expect(mismatched.status).toBe(403);

    expect(auditEvents).toEqual([
      expect.objectContaining({ reason: "malformed_session_id", requestMethod: "POST", httpStatus: 400 }),
      expect.objectContaining({ reason: "unknown_session", requestMethod: "POST", httpStatus: 404 }),
      expect.objectContaining({ reason: "principal_mismatch", requestMethod: "POST", httpStatus: 403 }),
    ]);
    const serialized = JSON.stringify(auditEvents);
    expect(serialized).not.toContain(attackerValue);
    expect(serialized).not.toContain(unknownId);
    expect(serialized).not.toContain(liveSessionId);
    expect(serialized).not.toContain("operator-other");
    expect(serialized.length).toBeLessThan(1_000);
  });

  it("audits session-capacity and post-initialization rate denials without identities", async () => {
    const startedAtMs = Date.now();
    const expiresAt = Math.floor(startedAtMs / 1000) + 60;
    const capacityNow = { value: startedAtMs };
    const capacityFixture = await fixture(capacityNow, expiresAt, { maxSessionsPerPrincipal: 1 });
    const first = await postJson(capacityFixture.url, "read-token", initializeRequest(1));
    expect(first.status).toBe(200);
    await first.body?.cancel();
    const capacityDenied = await postJson(capacityFixture.url, "read-token", initializeRequest(2));
    expect(capacityDenied.status).toBe(429);
    expect(capacityDenied.headers.get("retry-after")).toBeTruthy();
    expect(capacityFixture.auditEvents).toContainEqual(expect.objectContaining({
      reason: "principal_capacity",
      httpStatus: 429,
      retryAfterSeconds: expect.any(Number),
    }));

    const rateNow = { value: startedAtMs };
    const rateFixture = await fixture(rateNow, expiresAt, { postInitializeRateLimitMaxRequests: 1 });
    const initializedSession = await postJson(rateFixture.url, "full-token", initializeRequest(3));
    const sessionId = initializedSession.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    await initializedSession.body?.cancel();
    const notification = await postJson(rateFixture.url, "full-token", {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }, sessionId!);
    expect(notification.status).toBe(202);
    const rateDenied = await postJson(rateFixture.url, "full-token", {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/list",
      params: {},
    }, sessionId!);
    expect(rateDenied.status).toBe(429);
    expect(rateDenied.headers.get("retry-after")).toBe("60");
    expect(rateFixture.auditEvents).toContainEqual(expect.objectContaining({
      reason: "post_initialize_rate_limited",
      httpStatus: 429,
      retryAfterSeconds: 60,
    }));
    const serialized = JSON.stringify([...capacityFixture.auditEvents, ...rateFixture.auditEvents]);
    expect(serialized).not.toContain(sessionId);
    expect(serialized).not.toContain("full-token");
    expect(serialized).not.toContain("operator-42");
  });

  it("routes a privileged elicitation to its POST response while a narrower standalone SSE remains open", async () => {
    const startedAtMs = Date.now();
    const expiresAt = Math.floor(startedAtMs / 1000) + 60;
    const now = { value: startedAtMs };
    const { url } = await fixture(now, expiresAt);
    const initialization = await postJson(url, "full-token", initializeRequest());
    const sessionId = initialization.headers.get("mcp-session-id");
    expect(initialization.status).toBe(200);
    expect(sessionId).toBeTruthy();
    await initialization.body?.cancel();
    const initialized = await postJson(url, "full-token", {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }, sessionId!);
    expect(initialized.status).toBe(202);

    const standaloneAbort = new AbortController();
    const standalone = await fetch(url, {
      method: "GET",
      signal: standaloneAbort.signal,
      headers: {
        authorization: "Bearer read-token",
        accept: "text/event-stream",
        "mcp-session-id": sessionId!,
        "mcp-protocol-version": "2025-11-25",
      },
    });
    expect(standalone.status).toBe(200);
    const standaloneMessages = new SseMessages(standalone.body);

    const toolResponse = await postJson(url, "full-token", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "review_tesla_x_draft",
        arguments: { draftId: pendingDraft.id },
      },
    }, sessionId!);
    expect(toolResponse.status).toBe(200);
    const toolMessages = new SseMessages(toolResponse.body);
    const elicitation = await toolMessages.until((message) => message?.method === "elicitation/create");
    expect(elicitation.id).toBeDefined();

    const standaloneLog = await standaloneMessages.until((message) => message?.method === "notifications/message");
    expect(standaloneLog.method).toBe("notifications/message");
    expect(standaloneLog.method).not.toBe("elicitation/create");

    const elicitationReply = await postJson(url, "full-token", {
      jsonrpc: "2.0",
      id: elicitation.id,
      result: { action: "cancel" },
    }, sessionId!);
    expect(elicitationReply.status).toBe(202);
    const result = await toolMessages.until((message) => message?.id === 2 && message?.result);
    expect(result.result.structuredContent).toMatchObject({ data: { reviewed: false, reason: "cancel" } });
    standaloneAbort.abort();
  });

  it("rejects a narrower token that races a privileged elicitation response or cancellation", async () => {
    const startedAtMs = Date.now();
    const expiresAt = Math.floor(startedAtMs / 1000) + 60;
    const now = { value: startedAtMs };
    const { auditEvents, url } = await fixture(now, expiresAt);
    const initialization = await postJson(url, "full-token", initializeRequest());
    const sessionId = initialization.headers.get("mcp-session-id");
    expect(initialization.status).toBe(200);
    expect(sessionId).toBeTruthy();
    await initialization.body?.cancel();
    const initialized = await postJson(url, "full-token", {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }, sessionId!);
    expect(initialized.status).toBe(202);

    const toolResponse = await postJson(url, "full-token", {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: {
        name: "review_tesla_x_draft",
        arguments: { draftId: pendingDraft.id },
      },
    }, sessionId!);
    expect(toolResponse.status).toBe(200);
    const toolMessages = new SseMessages(toolResponse.body);
    const elicitation = await toolMessages.until((message) => message?.method === "elicitation/create");

    const injected = await postJson(url, "read-token", {
      jsonrpc: "2.0",
      id: elicitation.id,
      result: {
        action: "accept",
        content: {
          reviewer: "read-only-attacker",
          decision: "approve",
          confirmation: `APPROVE ${pendingDraft.id}`,
        },
      },
    }, sessionId!);
    expect(injected.status).toBe(403);
    expect(await injected.json()).toMatchObject({
      error: { message: expect.stringMatching(/response authorization does not match/i) },
    });

    const cancelled = await postJson(url, "read-token", {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 22, reason: "raced cancellation" },
    }, sessionId!);
    expect(cancelled.status).toBe(403);

    const legitimate = await postJson(url, "full-token", {
      jsonrpc: "2.0",
      id: elicitation.id,
      result: { action: "cancel" },
    }, sessionId!);
    expect(legitimate.status).toBe(202);
    const result = await toolMessages.until((message) => message?.id === 22 && message?.result);
    expect(result.result.structuredContent).toMatchObject({ data: { reviewed: false, reason: "cancel" } });
    expect(auditEvents.filter((event) => event.reason === "response_authorization_mismatch")).toHaveLength(2);
  });
});
