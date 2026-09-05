import { FixedWindowRateLimiter } from "../security/fixedWindowRateLimiter.js";

export type EditorialMcpSessionPolicy = {
  maxActiveSessions: number;
  maxSessionsPerPrincipal: number;
  maxInFlightRequestsPerSession: number;
  maxInFlightRequestsPerPrincipal: number;
  idleTtlMs: number;
  absoluteTtlMs: number;
  cleanupIntervalMs: number;
  initializeRateLimitMaxRequests: number;
  initializeRateLimitWindowMs: number;
  initializeRateLimitBlockMs: number;
  postInitializeRateLimitMaxRequests: number;
  postInitializeRateLimitWindowMs: number;
  postInitializeRateLimitBlockMs: number;
};

export type EditorialMcpSessionPolicyInput = {
  maxActiveSessions: number;
  maxSessionsPerPrincipal: number;
  maxInFlightRequestsPerSession: number;
  maxInFlightRequestsPerPrincipal: number;
  idleTtlSeconds: number;
  absoluteTtlSeconds: number;
  cleanupIntervalSeconds: number;
  initializeRateLimitMaxRequests: number;
  initializeRateLimitWindowSeconds: number;
  initializeRateLimitBlockSeconds: number;
  postInitializeRateLimitMaxRequests: number;
  postInitializeRateLimitWindowSeconds: number;
  postInitializeRateLimitBlockSeconds: number;
};

export function createEditorialMcpSessionPolicy(input: EditorialMcpSessionPolicyInput): EditorialMcpSessionPolicy {
  if (input.maxSessionsPerPrincipal > input.maxActiveSessions) {
    throw new Error("EDITORIAL_MCP_MAX_SESSIONS_PER_PRINCIPAL cannot exceed EDITORIAL_MCP_MAX_ACTIVE_SESSIONS");
  }
  if (input.maxInFlightRequestsPerSession > input.maxInFlightRequestsPerPrincipal) {
    throw new Error("EDITORIAL_MCP_MAX_IN_FLIGHT_REQUESTS_PER_SESSION cannot exceed EDITORIAL_MCP_MAX_IN_FLIGHT_REQUESTS_PER_PRINCIPAL");
  }
  if (input.idleTtlSeconds > input.absoluteTtlSeconds) {
    throw new Error("EDITORIAL_MCP_SESSION_IDLE_TTL_SECONDS cannot exceed EDITORIAL_MCP_SESSION_ABSOLUTE_TTL_SECONDS");
  }
  return {
    maxActiveSessions: input.maxActiveSessions,
    maxSessionsPerPrincipal: input.maxSessionsPerPrincipal,
    maxInFlightRequestsPerSession: input.maxInFlightRequestsPerSession,
    maxInFlightRequestsPerPrincipal: input.maxInFlightRequestsPerPrincipal,
    idleTtlMs: input.idleTtlSeconds * 1000,
    absoluteTtlMs: input.absoluteTtlSeconds * 1000,
    cleanupIntervalMs: input.cleanupIntervalSeconds * 1000,
    initializeRateLimitMaxRequests: input.initializeRateLimitMaxRequests,
    initializeRateLimitWindowMs: input.initializeRateLimitWindowSeconds * 1000,
    initializeRateLimitBlockMs: input.initializeRateLimitBlockSeconds * 1000,
    postInitializeRateLimitMaxRequests: input.postInitializeRateLimitMaxRequests,
    postInitializeRateLimitWindowMs: input.postInitializeRateLimitWindowSeconds * 1000,
    postInitializeRateLimitBlockMs: input.postInitializeRateLimitBlockSeconds * 1000,
  };
}

export type SessionAuthorization = Readonly<{
  scopes: readonly string[];
  expiresAtMs: number;
}>;

export type ManagedMcpSession<T> = {
  id: string;
  principal: string;
  value: T;
  createdAtMs: number;
  lastActivityAtMs: number;
  authorizationExpiresAtMs: number;
  scopeCeiling: readonly string[];
  activeShortRequests: number;
  activeStandaloneSse: boolean;
};

type PendingInitialization = {
  principal: string;
  authorization: SessionAuthorization;
};

export type SessionReservation = {
  readonly token: symbol;
  readonly principal: string;
};

export type SessionRequestKind = "short" | "standalone_sse";

export type SessionRequestLease<T> = Readonly<{
  session: ManagedMcpSession<T>;
  kind: SessionRequestKind;
}>;

export type InitializationDecision =
  | { allowed: true; reservation: SessionReservation }
  | {
    allowed: false;
    reason: "authorization_invalid" | "rate_limited" | "principal_capacity" | "global_capacity";
    status: 401 | 429 | 503;
    message: string;
    retryAfterSeconds?: number;
  };

export type SessionAcquisition<T> =
  | {
    status: "ok";
    session: ManagedMcpSession<T>;
    lease: SessionRequestLease<T>;
    effectiveScopes: readonly string[];
  }
  | { status: "unknown" }
  | { status: "expired"; session: ManagedMcpSession<T> }
  | { status: "principal_mismatch" }
  | {
    status: "denied";
    reason: "request_token_expired" | "scope_elevation" | "rate_limited" | "session_busy" | "principal_busy" | "sse_conflict";
    httpStatus: 401 | 403 | 429;
    message: string;
    retryAfterSeconds?: number;
  };

const SCOPE_PATTERN = /^[\x21\x23-\x5b\x5d-\x7e]{1,200}$/;

function normalizeAuthorization(input: SessionAuthorization, nowMs: number): SessionAuthorization {
  const scopes = [...new Set(input.scopes.map((scope) => String(scope || "").trim()).filter(Boolean))].sort();
  if (scopes.length > 128 || scopes.some((scope) => !SCOPE_PATTERN.test(scope))) {
    throw new Error("MCP session authorization scopes are invalid or exceed policy bounds");
  }
  const expiresAtMs = Number(input.expiresAtMs);
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= nowMs) {
    throw new Error("MCP session authorization expiry is missing or expired");
  }
  return Object.freeze({ scopes: Object.freeze(scopes), expiresAtMs });
}

export class EditorialMcpHttpSessionRegistry<T> {
  private readonly sessions = new Map<string, ManagedMcpSession<T>>();
  private readonly pending = new Map<symbol, PendingInitialization>();
  private readonly principalCounts = new Map<string, number>();
  private readonly pendingPrincipalCounts = new Map<string, number>();
  private readonly principalInFlightShortRequests = new Map<string, number>();
  private readonly activeLeases = new WeakSet<SessionRequestLease<T>>();
  private readonly initializationLimiter: FixedWindowRateLimiter;
  private readonly postInitializationLimiter: FixedWindowRateLimiter;

  constructor(
    private readonly policy: EditorialMcpSessionPolicy,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.initializationLimiter = new FixedWindowRateLimiter(
      policy.initializeRateLimitMaxRequests,
      policy.initializeRateLimitWindowMs,
      policy.initializeRateLimitBlockMs,
      Math.max(256, policy.maxActiveSessions * 4),
      now,
    );
    this.postInitializationLimiter = new FixedWindowRateLimiter(
      policy.postInitializeRateLimitMaxRequests,
      policy.postInitializeRateLimitWindowMs,
      policy.postInitializeRateLimitBlockMs,
      Math.max(256, policy.maxActiveSessions * 4),
      now,
    );
  }

  get size(): number {
    return this.sessions.size;
  }

  get pendingSize(): number {
    return this.pending.size;
  }

  reserveInitialization(principal: string, authorizationInput: SessionAuthorization): InitializationDecision {
    let authorization: SessionAuthorization;
    try {
      authorization = normalizeAuthorization(authorizationInput, this.now());
    } catch {
      return {
        allowed: false,
        reason: "authorization_invalid",
        status: 401,
        message: "Unauthorized: MCP initialization access token is expired or invalid",
      };
    }

    const rateDecision = this.initializationLimiter.consume(principal);
    if (!rateDecision.allowed) {
      return {
        allowed: false,
        reason: "rate_limited",
        status: 429,
        message: "Too Many Requests: MCP session initialization rate exceeded",
        retryAfterSeconds: rateDecision.retryAfterSeconds,
      };
    }

    const principalTotal = (this.principalCounts.get(principal) || 0)
      + (this.pendingPrincipalCounts.get(principal) || 0);
    if (principalTotal >= this.policy.maxSessionsPerPrincipal) {
      return {
        allowed: false,
        reason: "principal_capacity",
        status: 429,
        message: "Too Many Requests: MCP session limit reached for principal",
        retryAfterSeconds: Math.max(1, Math.ceil(this.policy.idleTtlMs / 1000)),
      };
    }

    if (this.sessions.size + this.pending.size >= this.policy.maxActiveSessions) {
      // A new or malformed initialization must never displace another
      // principal's valid session. Expired sessions are reclaimed explicitly
      // by removeExpired() before reservation; live capacity fails closed.
      return {
        allowed: false,
        reason: "global_capacity",
        status: 503,
        message: "Service Unavailable: MCP session capacity reached",
        retryAfterSeconds: Math.max(1, Math.ceil(this.policy.cleanupIntervalMs / 1000)),
      };
    }

    const reservation: SessionReservation = { token: Symbol("mcp-session-reservation"), principal };
    this.pending.set(reservation.token, { principal, authorization });
    this.incrementCount(this.pendingPrincipalCounts, principal);
    return { allowed: true, reservation };
  }

  cancelInitialization(reservation: SessionReservation): void {
    const pending = this.pending.get(reservation.token);
    if (!pending) return;
    this.pending.delete(reservation.token);
    this.decrementCount(this.pendingPrincipalCounts, pending.principal);
  }

  activate(sessionId: string, reservation: SessionReservation, value: T): ManagedMcpSession<T> {
    const pending = this.pending.get(reservation.token);
    if (!pending || pending.principal !== reservation.principal) {
      throw new Error("MCP session initialization reservation is missing or invalid");
    }
    if (this.sessions.has(sessionId)) throw new Error("MCP session identifier collision");
    const nowMs = this.now();
    if (pending.authorization.expiresAtMs <= nowMs) {
      this.cancelInitialization(reservation);
      throw new Error("MCP session initialization authorization expired before activation");
    }
    this.cancelInitialization(reservation);
    const session: ManagedMcpSession<T> = {
      id: sessionId,
      principal: pending.principal,
      value,
      createdAtMs: nowMs,
      lastActivityAtMs: nowMs,
      authorizationExpiresAtMs: Math.min(pending.authorization.expiresAtMs, nowMs + this.policy.absoluteTtlMs),
      scopeCeiling: pending.authorization.scopes,
      activeShortRequests: 0,
      activeStandaloneSse: false,
    };
    this.sessions.set(sessionId, session);
    this.incrementCount(this.principalCounts, pending.principal);
    return session;
  }

  acquire(
    sessionId: string,
    principal: string,
    authorizationInput: SessionAuthorization,
    kind: SessionRequestKind = "short",
  ): SessionAcquisition<T> {
    const session = this.sessions.get(sessionId);
    if (!session) return { status: "unknown" };
    if (session.principal !== principal) return { status: "principal_mismatch" };
    const nowMs = this.now();
    if (this.isExpired(session, nowMs)) {
      this.remove(sessionId);
      return { status: "expired", session };
    }

    let authorization: SessionAuthorization;
    try {
      authorization = normalizeAuthorization(authorizationInput, nowMs);
    } catch {
      return {
        status: "denied",
        reason: "request_token_expired",
        httpStatus: 401,
        message: "Unauthorized: MCP request access token is expired or invalid",
      };
    }
    const ceiling = new Set(session.scopeCeiling);
    if (authorization.scopes.some((scope) => !ceiling.has(scope))) {
      return {
        status: "denied",
        reason: "scope_elevation",
        httpStatus: 403,
        message: "Forbidden: MCP session scope elevation requires re-initialization",
      };
    }

    const rateDecision = this.postInitializationLimiter.consume(principal);
    if (!rateDecision.allowed) {
      return {
        status: "denied",
        reason: "rate_limited",
        httpStatus: 429,
        message: "Too Many Requests: MCP post-initialization request rate exceeded",
        retryAfterSeconds: rateDecision.retryAfterSeconds,
      };
    }

    if (kind === "standalone_sse") {
      if (session.activeStandaloneSse) {
        return {
          status: "denied",
          reason: "sse_conflict",
          httpStatus: 429,
          message: "Too Many Requests: MCP session already has an active standalone SSE stream",
          retryAfterSeconds: 1,
        };
      }
      session.activeStandaloneSse = true;
    } else {
      if (session.activeShortRequests >= this.policy.maxInFlightRequestsPerSession) {
        return {
          status: "denied",
          reason: "session_busy",
          httpStatus: 429,
          message: "Too Many Requests: MCP session in-flight request limit reached",
          retryAfterSeconds: 1,
        };
      }
      const principalInFlight = this.principalInFlightShortRequests.get(principal) || 0;
      if (principalInFlight >= this.policy.maxInFlightRequestsPerPrincipal) {
        return {
          status: "denied",
          reason: "principal_busy",
          httpStatus: 429,
          message: "Too Many Requests: MCP principal in-flight request limit reached",
          retryAfterSeconds: 1,
        };
      }
      session.activeShortRequests += 1;
      this.incrementCount(this.principalInFlightShortRequests, principal);
    }

    session.lastActivityAtMs = nowMs;
    this.refreshLru(session);
    const lease: SessionRequestLease<T> = Object.freeze({ session, kind });
    this.activeLeases.add(lease);
    return { status: "ok", session, lease, effectiveScopes: authorization.scopes };
  }

  release(lease: SessionRequestLease<T>): void {
    if (!this.activeLeases.has(lease)) return;
    this.activeLeases.delete(lease);
    const { session, kind } = lease;
    if (kind === "standalone_sse") {
      session.activeStandaloneSse = false;
    } else {
      session.activeShortRequests = Math.max(0, session.activeShortRequests - 1);
      this.decrementCount(this.principalInFlightShortRequests, session.principal);
    }
    if (this.sessions.get(session.id) !== session) return;
    session.lastActivityAtMs = this.now();
    this.refreshLru(session);
  }

  remove(sessionId: string): ManagedMcpSession<T> | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    this.sessions.delete(sessionId);
    this.decrementCount(this.principalCounts, session.principal);
    return session;
  }

  removeExpired(): ManagedMcpSession<T>[] {
    const nowMs = this.now();
    const expired: ManagedMcpSession<T>[] = [];
    // The scan is strictly bounded by maxActiveSessions; the map cannot exceed that capacity.
    for (const session of this.sessions.values()) {
      if (!this.isExpired(session, nowMs)) continue;
      const removed = this.remove(session.id);
      if (removed) expired.push(removed);
    }
    return expired;
  }

  drain(): ManagedMcpSession<T>[] {
    const drained = [...this.sessions.values()];
    this.sessions.clear();
    this.pending.clear();
    this.principalCounts.clear();
    this.pendingPrincipalCounts.clear();
    this.principalInFlightShortRequests.clear();
    return drained;
  }

  private isExpired(session: ManagedMcpSession<T>, nowMs: number): boolean {
    if (nowMs >= session.authorizationExpiresAtMs) return true;
    return !session.activeStandaloneSse
      && session.activeShortRequests === 0
      && nowMs - session.lastActivityAtMs >= this.policy.idleTtlMs;
  }

  private refreshLru(session: ManagedMcpSession<T>): void {
    this.sessions.delete(session.id);
    this.sessions.set(session.id, session);
  }

  private incrementCount(counts: Map<string, number>, principal: string): void {
    counts.set(principal, (counts.get(principal) || 0) + 1);
  }

  private decrementCount(counts: Map<string, number>, principal: string): void {
    const next = (counts.get(principal) || 0) - 1;
    if (next > 0) counts.set(principal, next);
    else counts.delete(principal);
  }
}
