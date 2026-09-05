import { describe, expect, it } from "vitest";
import {
  createEditorialMcpSessionPolicy,
  EditorialMcpHttpSessionRegistry,
  type EditorialMcpSessionPolicyInput,
} from "../src/editorialMcp/httpSessionRegistry.js";

const baseInput: EditorialMcpSessionPolicyInput = {
  maxActiveSessions: 3,
  maxSessionsPerPrincipal: 2,
  maxInFlightRequestsPerSession: 2,
  maxInFlightRequestsPerPrincipal: 3,
  idleTtlSeconds: 10,
  absoluteTtlSeconds: 30,
  cleanupIntervalSeconds: 1,
  initializeRateLimitMaxRequests: 10,
  initializeRateLimitWindowSeconds: 60,
  initializeRateLimitBlockSeconds: 120,
  postInitializeRateLimitMaxRequests: 20,
  postInitializeRateLimitWindowSeconds: 60,
  postInitializeRateLimitBlockSeconds: 120,
};

const fullAuthorization = {
  scopes: ["editorial:read", "editorial:review", "editorial:publish"],
  expiresAtMs: 4_000_000_000_000,
} as const;

function activate(
  registry: EditorialMcpHttpSessionRegistry<{ label: string }>,
  principal: string,
  id: string,
) {
  const decision = registry.reserveInitialization(principal, fullAuthorization);
  if (!decision.allowed) throw new Error(decision.message);
  return registry.activate(id, decision.reservation, { label: id });
}

describe("EditorialMcpHttpSessionRegistry", () => {
  it("expires inactive sessions by idle TTL while activity refreshes LRU state", () => {
    let nowMs = 0;
    const registry = new EditorialMcpHttpSessionRegistry<{ label: string }>(
      createEditorialMcpSessionPolicy(baseInput),
      () => nowMs,
    );
    activate(registry, "client\0operator", "session-1");

    nowMs = 9_000;
    const acquisition = registry.acquire("session-1", "client\0operator", fullAuthorization);
    expect(acquisition.status).toBe("ok");
    if (acquisition.status === "ok") registry.release(acquisition.lease);
    nowMs = 18_999;
    expect(registry.removeExpired()).toEqual([]);
    nowMs = 19_000;
    expect(registry.removeExpired().map((session) => session.id)).toEqual(["session-1"]);
  });

  it("does not idle-expire an in-flight request but always enforces absolute expiry", () => {
    let nowMs = 0;
    const registry = new EditorialMcpHttpSessionRegistry<{ label: string }>(
      createEditorialMcpSessionPolicy(baseInput),
      () => nowMs,
    );
    activate(registry, "client\0operator", "session-1");
    const acquisition = registry.acquire("session-1", "client\0operator", fullAuthorization);
    expect(acquisition.status).toBe("ok");

    nowMs = 20_000;
    expect(registry.removeExpired()).toEqual([]);
    nowMs = 30_000;
    expect(registry.removeExpired().map((session) => session.id)).toEqual(["session-1"]);
  });

  it("enforces principal limits across active and pending initialization", () => {
    const registry = new EditorialMcpHttpSessionRegistry<{ label: string }>(
      createEditorialMcpSessionPolicy(baseInput),
    );
    activate(registry, "client\0operator", "session-1");
    const pending = registry.reserveInitialization("client\0operator", fullAuthorization);
    expect(pending.allowed).toBe(true);
    const denied = registry.reserveInitialization("client\0operator", fullAuthorization);

    expect(denied).toMatchObject({
      allowed: false,
      status: 429,
      message: expect.stringContaining("limit reached for principal"),
    });
    if (pending.allowed) registry.cancelInitialization(pending.reservation);
    expect(registry.pendingSize).toBe(0);
  });

  it("fails closed without touching a session owned by another OAuth principal", () => {
    const registry = new EditorialMcpHttpSessionRegistry<{ label: string }>(
      createEditorialMcpSessionPolicy(baseInput),
    );
    activate(registry, "client-a\0operator-a", "session-a");

    expect(registry.acquire("session-a", "client-b\0operator-b", fullAuthorization)).toEqual({
      status: "principal_mismatch",
    });
    expect(registry.size).toBe(1);
    expect(registry.acquire("session-a", "client-a\0operator-a", fullAuthorization).status).toBe("ok");
  });

  it("rejects cross-principal initialization without evicting an inactive valid session", () => {
    let nowMs = 0;
    const policy = createEditorialMcpSessionPolicy({
      ...baseInput,
      maxActiveSessions: 2,
    });
    const registry = new EditorialMcpHttpSessionRegistry<{ label: string }>(policy, () => nowMs);
    activate(registry, "client-a\0operator", "session-a");
    nowMs = 1;
    activate(registry, "client-b\0operator", "session-b");
    nowMs = 2;
    const recentlyUsed = registry.acquire("session-b", "client-b\0operator", fullAuthorization);
    if (recentlyUsed.status === "ok") registry.release(recentlyUsed.lease);

    const decision = registry.reserveInitialization("client-c\0operator", fullAuthorization);

    expect(decision).toMatchObject({ allowed: false, status: 503 });
    expect(registry.acquire("session-a", "client-a\0operator", fullAuthorization).status).toBe("ok");
    expect(registry.acquire("session-b", "client-b\0operator", fullAuthorization).status).toBe("ok");
  });

  it("keeps existing sessions when a reserved initialization is cancelled", () => {
    const policy = createEditorialMcpSessionPolicy({
      ...baseInput,
      maxActiveSessions: 2,
    });
    const registry = new EditorialMcpHttpSessionRegistry<{ label: string }>(policy);
    activate(registry, "client-a\0operator", "session-a");
    const pending = registry.reserveInitialization("client-b\0operator", fullAuthorization);
    expect(pending.allowed).toBe(true);
    if (pending.allowed) registry.cancelInitialization(pending.reservation);

    expect(registry.size).toBe(1);
    expect(registry.pendingSize).toBe(0);
    expect(registry.acquire("session-a", "client-a\0operator", fullAuthorization).status).toBe("ok");
  });

  it("rejects new sessions when global capacity contains only active requests", () => {
    const policy = createEditorialMcpSessionPolicy({
      ...baseInput,
      maxActiveSessions: 2,
    });
    const registry = new EditorialMcpHttpSessionRegistry<{ label: string }>(policy);
    const first = activate(registry, "client-a\0operator", "session-a");
    const second = activate(registry, "client-b\0operator", "session-b");
    expect(registry.acquire(first.id, first.principal, fullAuthorization).status).toBe("ok");
    expect(registry.acquire(second.id, second.principal, fullAuthorization).status).toBe("ok");

    expect(registry.reserveInitialization("client-c\0operator", fullAuthorization)).toMatchObject({
      allowed: false,
      status: 503,
    });
  });

  it("rate-limits repeated initialization attempts per authenticated principal", () => {
    let nowMs = 0;
    const policy = createEditorialMcpSessionPolicy({
      ...baseInput,
      initializeRateLimitMaxRequests: 2,
    });
    const registry = new EditorialMcpHttpSessionRegistry<{ label: string }>(policy, () => nowMs);
    for (let index = 0; index < 2; index += 1) {
      const decision = registry.reserveInitialization("client\0operator", fullAuthorization);
      expect(decision.allowed).toBe(true);
      if (decision.allowed) registry.cancelInitialization(decision.reservation);
    }

    expect(registry.reserveInitialization("client\0operator", fullAuthorization)).toMatchObject({
      allowed: false,
      status: 429,
      retryAfterSeconds: 120,
    });
    nowMs = 120_000;
    expect(registry.reserveInitialization("client\0operator", {
      ...fullAuthorization,
      expiresAtMs: 180_000,
    }).allowed).toBe(true);
  });

  it("binds a session to the initialization token expiry and scope ceiling", () => {
    let nowMs = 1_000;
    const registry = new EditorialMcpHttpSessionRegistry<{ label: string }>(
      createEditorialMcpSessionPolicy(baseInput),
      () => nowMs,
    );
    const readOnly = { scopes: ["editorial:read"], expiresAtMs: 8_000 } as const;
    const decision = registry.reserveInitialization("client\0operator", readOnly);
    if (!decision.allowed) throw new Error(decision.message);
    const session = registry.activate("session-read", decision.reservation, { label: "read" });

    expect(session.scopeCeiling).toEqual(["editorial:read"]);
    expect(session.authorizationExpiresAtMs).toBe(8_000);
    expect(registry.acquire("session-read", "client\0operator", {
      scopes: ["editorial:read", "editorial:review"],
      expiresAtMs: 20_000,
    })).toMatchObject({
      status: "denied",
      reason: "scope_elevation",
      httpStatus: 403,
    });

    nowMs = 8_000;
    expect(registry.acquire("session-read", "client\0operator", {
      scopes: ["editorial:read"],
      expiresAtMs: 20_000,
    })).toMatchObject({ status: "expired" });
    expect(registry.size).toBe(0);
  });

  it("does not activate a reservation after its initialization token expires", () => {
    let nowMs = 1_000;
    const registry = new EditorialMcpHttpSessionRegistry<{ label: string }>(
      createEditorialMcpSessionPolicy(baseInput),
      () => nowMs,
    );
    const decision = registry.reserveInitialization("client\0operator", {
      scopes: ["editorial:read"],
      expiresAtMs: 2_000,
    });
    if (!decision.allowed) throw new Error(decision.message);
    nowMs = 2_000;

    expect(() => registry.activate("session-late", decision.reservation, { label: "late" }))
      .toThrow(/expired before activation/);
    expect(registry.pendingSize).toBe(0);
    expect(registry.size).toBe(0);
  });

  it("tracks one read-only standalone SSE separately from a privileged short request", () => {
    const registry = new EditorialMcpHttpSessionRegistry<{ label: string }>(
      createEditorialMcpSessionPolicy(baseInput),
    );
    activate(registry, "client\0operator", "session-1");
    const sse = registry.acquire("session-1", "client\0operator", {
      scopes: ["editorial:read"],
      expiresAtMs: fullAuthorization.expiresAtMs,
    }, "standalone_sse");
    expect(sse.status).toBe("ok");
    const privilegedPost = registry.acquire("session-1", "client\0operator", fullAuthorization, "short");
    expect(privilegedPost.status).toBe("ok");
    expect(registry.acquire("session-1", "client\0operator", {
      scopes: ["editorial:read"],
      expiresAtMs: fullAuthorization.expiresAtMs,
    }, "standalone_sse")).toMatchObject({
      status: "denied",
      reason: "sse_conflict",
      httpStatus: 429,
    });
    if (privilegedPost.status === "ok") registry.release(privilegedPost.lease);
    if (sse.status === "ok") registry.release(sse.lease);
  });

  it("enforces session and principal short-request concurrency and releases idempotently", () => {
    const policy = createEditorialMcpSessionPolicy({
      ...baseInput,
      maxInFlightRequestsPerSession: 1,
      maxInFlightRequestsPerPrincipal: 1,
    });
    const registry = new EditorialMcpHttpSessionRegistry<{ label: string }>(policy);
    const firstSession = activate(registry, "client\0operator", "session-1");
    activate(registry, "client\0operator", "session-2");
    const first = registry.acquire(firstSession.id, firstSession.principal, fullAuthorization);
    expect(first.status).toBe("ok");
    expect(registry.acquire("session-1", "client\0operator", fullAuthorization)).toMatchObject({
      status: "denied",
      reason: "session_busy",
    });
    expect(registry.acquire("session-2", "client\0operator", fullAuthorization)).toMatchObject({
      status: "denied",
      reason: "principal_busy",
    });
    if (first.status !== "ok") throw new Error("expected request lease");
    registry.release(first.lease);
    registry.release(first.lease);
    const retried = registry.acquire("session-2", "client\0operator", fullAuthorization);
    expect(retried.status).toBe("ok");
    if (retried.status === "ok") registry.release(retried.lease);
  });

  it("rate-limits post-initialization traffic before granting an in-flight lease", () => {
    let nowMs = 0;
    const policy = createEditorialMcpSessionPolicy({
      ...baseInput,
      postInitializeRateLimitMaxRequests: 2,
    });
    const registry = new EditorialMcpHttpSessionRegistry<{ label: string }>(policy, () => nowMs);
    activate(registry, "client\0operator", "session-1");
    for (let index = 0; index < 2; index += 1) {
      const acquired = registry.acquire("session-1", "client\0operator", fullAuthorization);
      expect(acquired.status).toBe("ok");
      if (acquired.status === "ok") registry.release(acquired.lease);
    }
    expect(registry.acquire("session-1", "client\0operator", fullAuthorization)).toMatchObject({
      status: "denied",
      reason: "rate_limited",
      httpStatus: 429,
      retryAfterSeconds: 120,
    });
    nowMs = 120_000;
    expect(registry.acquire("session-1", "client\0operator", {
      ...fullAuthorization,
      expiresAtMs: 180_000,
    }).status).toBe("expired");
  });

  it("rejects inconsistent lifetime and capacity configuration", () => {
    expect(() => createEditorialMcpSessionPolicy({
      ...baseInput,
      maxActiveSessions: 1,
      maxSessionsPerPrincipal: 2,
    })).toThrow(/cannot exceed EDITORIAL_MCP_MAX_ACTIVE_SESSIONS/);
    expect(() => createEditorialMcpSessionPolicy({
      ...baseInput,
      idleTtlSeconds: 31,
      absoluteTtlSeconds: 30,
    })).toThrow(/cannot exceed EDITORIAL_MCP_SESSION_ABSOLUTE_TTL_SECONDS/);
    expect(() => createEditorialMcpSessionPolicy({
      ...baseInput,
      maxInFlightRequestsPerSession: 4,
      maxInFlightRequestsPerPrincipal: 3,
    })).toThrow(/MAX_IN_FLIGHT_REQUESTS_PER_SESSION/);
  });
});
