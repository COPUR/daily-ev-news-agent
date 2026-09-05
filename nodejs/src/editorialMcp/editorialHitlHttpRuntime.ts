import http from "node:http";
import { randomUUID } from "node:crypto";
import express from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { InvalidTokenError, OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest, JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { env } from "../config/env.js";
import { McpOidcTokenVerifier } from "../infrastructure/security/mcpOidcTokenVerifier.js";
import { FixedWindowRateLimiter } from "../security/fixedWindowRateLimiter.js";
import { logger } from "../utils/logger.js";
import { createEditorialHitlMcpServer } from "./editorialHitlMcp.js";
import { createEditorialHitlRuntime } from "./editorialHitlRuntime.js";
import {
  createEditorialMcpSessionPolicy,
  EditorialMcpHttpSessionRegistry,
  type ManagedMcpSession,
  type SessionAuthorization,
  type SessionRequestLease,
  type SessionReservation,
} from "./httpSessionRegistry.js";
import {
  isEditorialMcpTrustedProxyPeer,
  isEditorialMcpLoopbackUrl,
  normalizeEditorialMcpNetworkBoundary,
  normalizeEditorialMcpPublicUrl,
  requireEditorialMcpSingleTenant,
} from "./httpConfigPolicy.js";
import {
  McpResponseAuthorizationGuard,
  type McpResponseAuthorization,
} from "./httpResponseAuthorization.js";

const DEFAULT_SCOPES = {
  read: "daily-ev:editorial:read",
  review: "daily-ev:editorial:review",
  publish: "daily-ev:x:publish",
} as const;

type AuthenticatedRequest = express.Request & { auth?: AuthInfo };
type EditorialMcpSession = {
  server: ReturnType<typeof createEditorialHitlMcpServer>;
  transport: StreamableHTTPServerTransport;
  responseAuthorization: McpResponseAuthorizationGuard;
  authorizationExpiryTimer?: NodeJS.Timeout;
};

export type EditorialMcpSessionAuditReason =
  | "malformed_session_id"
  | "unknown_session"
  | "expired_session"
  | "principal_mismatch"
  | "authorization_invalid"
  | "scope_elevation"
  | "initialize_rate_limited"
  | "post_initialize_rate_limited"
  | "principal_capacity"
  | "global_capacity"
  | "session_in_flight_capacity"
  | "principal_in_flight_capacity"
  | "standalone_sse_capacity"
  | "response_unknown"
  | "response_authorization_expired"
  | "response_authorization_mismatch"
  | "request_id_conflict"
  | "batch_not_supported"
  | "malformed_transport"
  | "request_too_large"
  | "untrusted_proxy"
  | "transport_error";

export type EditorialMcpSessionAuditEvent = Readonly<{
  component: "editorial_mcp_http";
  decision: "deny";
  reason: EditorialMcpSessionAuditReason;
  requestMethod: "GET" | "POST" | "DELETE" | "OTHER";
  httpStatus: 400 | 401 | 403 | 404 | 413 | 429 | 500 | 503;
  retryAfterSeconds?: number;
}>;

function boundedRequestMethod(value: unknown): EditorialMcpSessionAuditEvent["requestMethod"] {
  const method = String(value || "").toUpperCase();
  return method === "GET" || method === "POST" || method === "DELETE" ? method : "OTHER";
}

function defaultSessionSecurityAudit(event: EditorialMcpSessionAuditEvent): void {
  logger.warn(event, "editorial_mcp_session_request_denied");
}

function sessionPrincipal(auth: AuthInfo | undefined): string {
  const subject = String(auth?.extra?.subject || "").trim();
  const clientId = String(auth?.clientId || "").trim();
  if (!subject || !clientId) throw new Error("Authenticated MCP session identity is missing.");
  // A serialized tuple avoids delimiter-collision identities when OIDC claims contain control characters.
  return JSON.stringify([clientId, subject]);
}

function sessionId(request: express.Request): string | null {
  const header = request.headers["mcp-session-id"];
  return typeof header === "string" && /^[a-zA-Z0-9_-]{16,128}$/.test(header) ? header : null;
}

function sessionAuthorization(auth: AuthInfo | undefined): SessionAuthorization {
  const expiresAtSeconds = Number(auth?.expiresAt);
  return {
    scopes: auth?.scopes || [],
    expiresAtMs: Number.isSafeInteger(expiresAtSeconds) && expiresAtSeconds > 0
      ? expiresAtSeconds * 1000
      : Number.NaN,
  };
}

function responseAuthorization(
  principal: string,
  authorization: SessionAuthorization,
): McpResponseAuthorization {
  return Object.freeze({
    principal,
    scopes: Object.freeze([...authorization.scopes]),
    expiresAtMs: authorization.expiresAtMs,
  });
}

function jsonRpcError(response: express.Response, status: number, message: string): void {
  response.status(status).json({
    jsonrpc: "2.0",
    error: { code: -32000, message },
    id: null,
  });
}

function isValidJsonRpcBody(body: unknown): boolean {
  const values = Array.isArray(body) ? body : [body];
  return values.length > 0 && values.every((value) => JSONRPCMessageSchema.safeParse(value).success);
}

export function editorialMcpHttpConfig() {
  const requestedHost = String(process.env.EDITORIAL_MCP_HTTP_HOST || "127.0.0.1").trim();
  const port = Number(process.env.EDITORIAL_MCP_HTTP_PORT || 3001);
  const publicUrl = normalizeEditorialMcpPublicUrl(
    String(process.env.EDITORIAL_MCP_PUBLIC_URL || `http://127.0.0.1:${port}/mcp`),
  );
  const issuer = String(process.env.EDITORIAL_MCP_OAUTH_ISSUER || env.OAUTH2_ISSUER_URL || "").trim().replace(/\/+$/, "");
  const audience = String(process.env.EDITORIAL_MCP_OAUTH_AUDIENCE || env.OAUTH2_AUDIENCE || "").trim();
  const jwksUri = String(process.env.EDITORIAL_MCP_OAUTH_JWKS_URI || env.OAUTH2_JWKS_URI || (issuer ? `${issuer}/protocol/openid-connect/certs` : "")).trim();
  const jwksJson = String(process.env.EDITORIAL_MCP_OAUTH_JWKS_JSON || env.OAUTH2_JWKS_JSON || "").trim();
  const publicIsLoopback = isEditorialMcpLoopbackUrl(publicUrl);
  const tenancyMode = requireEditorialMcpSingleTenant(process.env.EDITORIAL_MCP_TENANCY_MODE);
  const networkBoundary = normalizeEditorialMcpNetworkBoundary({
    host: requestedHost,
    publicUrl,
    trustedProxyCidrsCsv: process.env.EDITORIAL_MCP_TRUSTED_PROXY_CIDRS_CSV,
  });
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Editorial MCP HTTP port is invalid.");
  if (!issuer || !audience || (!jwksUri && !jwksJson)) {
    throw new Error("Editorial MCP HTTP requires OIDC issuer, audience, and JWKS configuration.");
  }
  if (!publicIsLoopback && new URL(issuer).protocol !== "https:") {
    throw new Error("Public editorial MCP requires an HTTPS OIDC issuer.");
  }
  const allowedHosts = [...new Set([
    publicUrl.hostname,
    ...String(process.env.EDITORIAL_MCP_ALLOWED_HOSTS_CSV || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  ])].map((value) => new URL(`http://${value}`).hostname);
  const sessionPolicy = createEditorialMcpSessionPolicy({
    maxActiveSessions: env.EDITORIAL_MCP_MAX_ACTIVE_SESSIONS,
    maxSessionsPerPrincipal: env.EDITORIAL_MCP_MAX_SESSIONS_PER_PRINCIPAL,
    maxInFlightRequestsPerSession: env.EDITORIAL_MCP_MAX_IN_FLIGHT_REQUESTS_PER_SESSION,
    maxInFlightRequestsPerPrincipal: env.EDITORIAL_MCP_MAX_IN_FLIGHT_REQUESTS_PER_PRINCIPAL,
    idleTtlSeconds: env.EDITORIAL_MCP_SESSION_IDLE_TTL_SECONDS,
    absoluteTtlSeconds: env.EDITORIAL_MCP_SESSION_ABSOLUTE_TTL_SECONDS,
    cleanupIntervalSeconds: env.EDITORIAL_MCP_SESSION_CLEANUP_INTERVAL_SECONDS,
    initializeRateLimitWindowSeconds: env.EDITORIAL_MCP_INITIALIZE_RATE_LIMIT_WINDOW_SECONDS,
    initializeRateLimitMaxRequests: env.EDITORIAL_MCP_INITIALIZE_RATE_LIMIT_MAX_REQUESTS,
    initializeRateLimitBlockSeconds: env.EDITORIAL_MCP_INITIALIZE_RATE_LIMIT_BLOCK_SECONDS,
    postInitializeRateLimitWindowSeconds: env.EDITORIAL_MCP_POST_INIT_RATE_LIMIT_WINDOW_SECONDS,
    postInitializeRateLimitMaxRequests: env.EDITORIAL_MCP_POST_INIT_RATE_LIMIT_MAX_REQUESTS,
    postInitializeRateLimitBlockSeconds: env.EDITORIAL_MCP_POST_INIT_RATE_LIMIT_BLOCK_SECONDS,
  });
  return {
    host: networkBoundary.host,
    trustedProxyAddresses: networkBoundary.trustedProxyAddresses,
    tenancyMode,
    port,
    publicUrl,
    issuer,
    audience,
    jwksUri,
    jwksJson,
    allowedHosts,
    sessionPolicy,
  };
}

export function createEditorialHitlHttpApplication(input: {
  config: ReturnType<typeof editorialMcpHttpConfig>;
  runtime: Pick<Awaited<ReturnType<typeof createEditorialHitlRuntime>>, "service">;
  verifier: OAuthTokenVerifier;
  now?: () => number;
  securityAudit?: (event: EditorialMcpSessionAuditEvent) => void;
}) {
  const { config, runtime, verifier } = input;
  const app = createMcpExpressApp({ host: config.host, allowedHosts: config.allowedHosts });
  app.disable("x-powered-by");
  const auditLimiter = new FixedWindowRateLimiter(120, 60_000, 60_000, 32, input.now);
  const securityAudit = input.securityAudit ?? defaultSessionSecurityAudit;
  const auditDenial = (
    request: express.Request,
    reason: EditorialMcpSessionAuditReason,
    httpStatus: EditorialMcpSessionAuditEvent["httpStatus"],
    retryAfterSeconds?: number,
  ) => {
    if (!auditLimiter.consume(reason).allowed) return;
    const boundedRetry = Number.isFinite(retryAfterSeconds)
      ? Math.max(1, Math.min(86_400, Math.ceil(Number(retryAfterSeconds))))
      : undefined;
    try {
      securityAudit(Object.freeze({
        component: "editorial_mcp_http",
        decision: "deny",
        reason,
        requestMethod: boundedRequestMethod(request.method),
        httpStatus,
        ...(boundedRetry == null ? {} : { retryAfterSeconds: boundedRetry }),
      }));
    } catch {
      // Authentication denial remains authoritative when observability is unavailable.
    }
  };
  app.use((request, response, next) => {
    if (!isEditorialMcpTrustedProxyPeer(request.socket.remoteAddress, config.trustedProxyAddresses)) {
      auditDenial(request, "untrusted_proxy", 403);
      response.status(403).json({ error: "Untrusted reverse proxy peer" });
      return;
    }
    next();
  });
  app.use(express.json({ limit: "256kb" }));
  app.use((error: unknown, request: express.Request, response: express.Response, next: express.NextFunction) => {
    if (!error) {
      next();
      return;
    }
    const tooLarge = (error as { type?: string }).type === "entity.too.large";
    const status = tooLarge ? 413 : 400;
    auditDenial(request, tooLarge ? "request_too_large" : "malformed_transport", status);
    jsonRpcError(
      response,
      status,
      tooLarge ? "Payload Too Large: MCP request exceeds 256kb" : "Bad Request: Invalid JSON body",
    );
  });

  const metadata = {
    resource: config.publicUrl.toString(),
    authorization_servers: [config.issuer],
    scopes_supported: Object.values(DEFAULT_SCOPES),
    bearer_methods_supported: ["header"],
  };
  app.get("/.well-known/oauth-protected-resource", (_request, response) => response.json(metadata));
  app.get("/.well-known/oauth-protected-resource/mcp", (_request, response) => response.json(metadata));
  app.get("/health", (_request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.json({ status: "ok" });
  });

  const auditedVerifier: OAuthTokenVerifier = {
    async verifyAccessToken(token) {
      try {
        return await verifier.verifyAccessToken(token);
      } catch (error) {
        if (error instanceof OAuthError) throw error;
        // Verifier implementations frequently throw provider-specific errors.
        // Normalize them without returning or logging credential material.
        throw new InvalidTokenError("Access token verification failed");
      }
    },
  };
  const bearer = requireBearerAuth({
    verifier: auditedVerifier,
    requiredScopes: [DEFAULT_SCOPES.read],
    resourceMetadataUrl: new URL("/.well-known/oauth-protected-resource/mcp", config.publicUrl).toString(),
  });
  const sessions = new EditorialMcpHttpSessionRegistry<EditorialMcpSession>(config.sessionPolicy, input.now);
  const closeSessions = async (expired: ManagedMcpSession<EditorialMcpSession>[]) => {
    await Promise.all(expired.map(async ({ value }) => {
      if (value.authorizationExpiryTimer) clearTimeout(value.authorizationExpiryTimer);
      value.responseAuthorization.clear();
      await value.server.close().catch(() => undefined);
    }));
  };
  let cleanupPromise: Promise<void> | null = null;
  const cleanupTimer = setInterval(() => {
    if (cleanupPromise) return;
    cleanupPromise = closeSessions(sessions.removeExpired()).finally(() => {
      cleanupPromise = null;
    });
  }, config.sessionPolicy.cleanupIntervalMs);
  cleanupTimer.unref();
  let shuttingDown = false;

  const auditedBearer: express.RequestHandler = (request, response, next) => {
    let passed = false;
    const onFinish = () => {
      if (!passed && (response.statusCode === 401 || response.statusCode === 403)) {
        auditDenial(request, "authorization_invalid", response.statusCode);
      }
    };
    response.once("finish", onFinish);
    bearer(request, response, (error?: unknown) => {
      if (error) {
        next(error);
        return;
      }
      passed = true;
      response.off("finish", onFinish);
      next();
    });
  };

  app.all("/mcp", auditedBearer, async (request: AuthenticatedRequest, response) => {
    const requestedSessionId = sessionId(request);
    const rawSessionHeader = request.headers["mcp-session-id"];
    let createdSession: EditorialMcpSession | undefined;
    let initializationReservation: SessionReservation | undefined;
    let requestLease: SessionRequestLease<EditorialMcpSession> | undefined;
    try {
      if (shuttingDown) {
        jsonRpcError(response, 503, "Service Unavailable: MCP server is shutting down");
        return;
      }
      if (request.method === "POST" && Array.isArray(request.body)) {
        // The session registry leases and rate limits one HTTP request at a
        // time. Reject JSON-RPC batches so one lease cannot fan out into an
        // attacker-controlled number of concurrent tool/model operations.
        auditDenial(request, "batch_not_supported", 400);
        jsonRpcError(response, 400, "Bad Request: JSON-RPC batch requests are not supported");
        return;
      }
      if (request.method === "POST" && !isValidJsonRpcBody(request.body)) {
        auditDenial(request, "malformed_transport", 400);
        jsonRpcError(response, 400, "Bad Request: Invalid JSON-RPC message");
        return;
      }
      const principal = sessionPrincipal(request.auth);
      const requestAuthorization = sessionAuthorization(request.auth);
      const requestResponseAuthorization = responseAuthorization(principal, requestAuthorization);
      if (rawSessionHeader != null && !requestedSessionId) {
        auditDenial(request, "malformed_session_id", 400);
        jsonRpcError(response, 400, "Bad Request: Invalid MCP session ID");
        return;
      }

      let session: EditorialMcpSession | undefined;
      if (requestedSessionId) {
        const acquisition = sessions.acquire(
          requestedSessionId,
          principal,
          requestAuthorization,
          request.method === "GET" ? "standalone_sse" : "short",
        );
        if (acquisition.status === "unknown") {
          auditDenial(request, "unknown_session", 404);
          jsonRpcError(response, 404, "Not Found: Unknown MCP session");
          return;
        }
        if (acquisition.status === "expired") {
          await closeSessions([acquisition.session]);
          auditDenial(request, "expired_session", 401);
          response.setHeader("WWW-Authenticate", 'Bearer error="invalid_token"');
          jsonRpcError(response, 401, "Unauthorized: Expired MCP session; initialize again");
          return;
        }
        if (acquisition.status === "principal_mismatch") {
          auditDenial(request, "principal_mismatch", 403);
          jsonRpcError(response, 403, "Forbidden: MCP session identity mismatch");
          return;
        }
        if (acquisition.status === "denied") {
          const reason: EditorialMcpSessionAuditReason = ({
            request_token_expired: "authorization_invalid",
            scope_elevation: "scope_elevation",
            rate_limited: "post_initialize_rate_limited",
            session_busy: "session_in_flight_capacity",
            principal_busy: "principal_in_flight_capacity",
            sse_conflict: "standalone_sse_capacity",
          } as const)[acquisition.reason];
          auditDenial(request, reason, acquisition.httpStatus, acquisition.retryAfterSeconds);
          if (acquisition.httpStatus === 401) {
            response.setHeader("WWW-Authenticate", 'Bearer error="invalid_token"');
          }
          if (acquisition.retryAfterSeconds != null) {
            response.setHeader("Retry-After", String(acquisition.retryAfterSeconds));
          }
          jsonRpcError(response, acquisition.httpStatus, acquisition.message);
          return;
        }
        requestLease = acquisition.lease;
        // A refreshed token may narrow a session, but it can never raise the
        // scope ceiling captured by the initialization request.
        request.auth = { ...request.auth!, scopes: [...acquisition.effectiveScopes] };
        session = acquisition.session.value;
      }

      if (!session) {
        if (!isInitializeRequest(request.body)) {
          jsonRpcError(response, 400, "Bad Request: Initialize first and include the MCP session ID");
          return;
        }
        await closeSessions(sessions.removeExpired());
        const initialization = sessions.reserveInitialization(principal, requestAuthorization);
        if (!initialization.allowed) {
          const reason: EditorialMcpSessionAuditReason = ({
            authorization_invalid: "authorization_invalid",
            rate_limited: "initialize_rate_limited",
            principal_capacity: "principal_capacity",
            global_capacity: "global_capacity",
          } as const)[initialization.reason];
          auditDenial(request, reason, initialization.status, initialization.retryAfterSeconds);
          if (initialization.status === 401) {
            response.setHeader("WWW-Authenticate", 'Bearer error="invalid_token"');
          }
          if (initialization.retryAfterSeconds != null) {
            response.setHeader("Retry-After", String(initialization.retryAfterSeconds));
          }
          jsonRpcError(response, initialization.status, initialization.message);
          return;
        }
        initializationReservation = initialization.reservation;

        const server = createEditorialHitlMcpServer(runtime.service, {
          mode: "oauth_http",
          scopes: DEFAULT_SCOPES,
        });
        let initializedSession!: EditorialMcpSession;
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableJsonResponse: false,
          onsessioninitialized: (initializedId) => {
            if (shuttingDown) throw new Error("MCP server is shutting down");
            const reservation = initializationReservation;
            if (!reservation) throw new Error("MCP session initialization reservation was already consumed");
            const managed = sessions.activate(initializedId, reservation, initializedSession);
            const delayMs = Math.max(1, managed.authorizationExpiresAtMs - Date.now());
            initializedSession.authorizationExpiryTimer = setTimeout(() => {
              const expired = sessions.remove(initializedId);
              if (expired) void closeSessions([expired]);
            }, delayMs);
            initializedSession.authorizationExpiryTimer.unref();
            initializationReservation = undefined;
          },
          onsessionclosed: (closedId) => {
            const closed = sessions.remove(closedId);
            if (closed?.value.authorizationExpiryTimer) clearTimeout(closed.value.authorizationExpiryTimer);
          },
        });
        const responseAuthorizationGuard = new McpResponseAuthorizationGuard();
        initializedSession = { server, transport, responseAuthorization: responseAuthorizationGuard };
        createdSession = initializedSession;
        const send = transport.send.bind(transport);
        transport.send = async (message, options) => {
          const rollback = responseAuthorizationGuard.trackOutgoing(message, options?.relatedRequestId);
          try {
            await send(message, options);
            responseAuthorizationGuard.trackOutgoingCompletion(message);
          } catch (error) {
            rollback?.();
            throw error;
          }
        };
        transport.onclose = () => {
          const closedId = transport.sessionId;
          if (closedId) {
            const closed = sessions.remove(closedId);
            if (closed?.value.authorizationExpiryTimer) clearTimeout(closed.value.authorizationExpiryTimer);
          }
        };
        await server.connect(transport);
        session = initializedSession;
      }

      const responseDecision = session.responseAuthorization.authorizeAndTrackIncoming(
        request.body,
        requestResponseAuthorization,
        input.now?.() ?? Date.now(),
      );
      if (responseDecision) {
        const reason: EditorialMcpSessionAuditReason = ({
          unknown_response: "response_unknown",
          authorization_expired: "response_authorization_expired",
          authorization_mismatch: "response_authorization_mismatch",
          request_id_conflict: "request_id_conflict",
        } as const)[responseDecision.reason];
        auditDenial(request, reason, responseDecision.status);
        if (responseDecision.status === 401) {
          response.setHeader("WWW-Authenticate", 'Bearer error="invalid_token"');
        }
        jsonRpcError(response, responseDecision.status, responseDecision.message);
        return;
      }
      await session.transport.handleRequest(request, response, request.body);
    } catch {
      auditDenial(request, "transport_error", 500);
      if (createdSession) {
        const initializedId = createdSession.transport.sessionId;
        if (initializedId) sessions.remove(initializedId);
        if (createdSession.authorizationExpiryTimer) clearTimeout(createdSession.authorizationExpiryTimer);
        if (initializationReservation) sessions.cancelInitialization(initializationReservation);
        initializationReservation = undefined;
        await createdSession.server.close().catch(() => undefined);
        createdSession = undefined;
      }
      if (!response.headersSent) jsonRpcError(response, 500, "Internal MCP transport error");
    } finally {
      if (requestLease) sessions.release(requestLease);
      if (initializationReservation) {
        sessions.cancelInitialization(initializationReservation);
        initializationReservation = undefined;
        if (createdSession) await createdSession.server.close().catch(() => undefined);
      }
    }
  });

  const close = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(cleanupTimer);
    if (cleanupPromise) await cleanupPromise;
    await closeSessions(sessions.drain());
  };
  return { app, sessions, close };
}

export async function runEditorialHitlHttpServer(): Promise<void> {
  const config = editorialMcpHttpConfig();
  const runtime = await createEditorialHitlRuntime();
  const verifier = new McpOidcTokenVerifier({
    issuer: config.issuer,
    audience: config.audience,
    resource: config.publicUrl.toString(),
    jwksUri: config.jwksUri,
    jwksJson: config.jwksJson,
    clockToleranceSeconds: env.OAUTH2_CLOCK_SKEW_SECONDS,
    allowHttpLoopback: env.NODE_ENV !== "production",
  });
  const application = createEditorialHitlHttpApplication({ config, runtime, verifier });
  const httpServer = http.createServer(application.app);
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(config.port, config.host, resolve);
  });
  process.stderr.write(`[daily-ev-editorial-hitl-mcp] Streamable HTTP listening on ${config.host}:${config.port}.\n`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const serverClosed = new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await application.close();
    await serverClosed;
    await runtime.close();
  };
  process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
}
