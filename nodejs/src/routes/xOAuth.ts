import { Router, type Request } from "express";
import { EXPECTED_X_USERNAME, REQUIRED_X_OAUTH_SCOPES } from "../services/xOAuth/service.js";
import { xOAuthService } from "../services/xOAuth/index.js";
import { platformAdminService } from "../services/platformAdmin/index.js";
import { xOAuthAudit } from "../infrastructure/observability/xOAuthAudit.js";
import { sendError } from "./http.js";

type XOAuthRouteService = Pick<
  ReturnType<typeof xOAuthService>,
  "startConnection" | "completeCallback" | "status" | "refresh" | "disconnect"
>;

type AdminAuthorizer = (request: Request) => Promise<void>;

function stableErrorCode(error: unknown, fallback = "x_oauth_callback_failed"): string {
  const code = String((error as { code?: string } | null)?.code || fallback);
  return /^[a-z0-9_]{3,80}$/.test(code) ? code : fallback;
}

export function createXOAuthCallbackRouter(service: XOAuthRouteService = xOAuthService()) {
  const router = Router();
  router.get("/oauth/x/callback", async (request, reply) => {
    if (request.query.error) {
      xOAuthAudit.callbackRejected("authorization_denied");
      return reply.redirect(303, "/dashboard/?x_oauth=error&x_oauth_code=authorization_denied");
    }
    try {
      const status = await service.completeCallback({ code: request.query.code, state: request.query.state });
      xOAuthAudit.callbackCompleted({
        username: status.username,
        scopeCount: Array.isArray(status.scopes) ? status.scopes.length : 0,
        accessTokenExpiresAt: status.accessTokenExpiresAt ?? null,
      });
      return reply.redirect(303, "/dashboard/?x_oauth=connected");
    } catch (error) {
      const errorCode = stableErrorCode(error);
      xOAuthAudit.callbackFailed(errorCode);
      return reply.redirect(
        303,
        `/dashboard/?x_oauth=error&x_oauth_code=${encodeURIComponent(errorCode)}`,
      );
    }
  });
  return router;
}

export function createXOAuthAdminRouter(
  service: XOAuthRouteService = xOAuthService(),
  authorize: AdminAuthorizer = (request) => platformAdminService().authorizeSecretAdminAccess(request),
) {
  const router = Router();
  router.post("/oauth/x/connect", async (request, reply) => {
    try {
      await authorize(request);
      const result = await service.startConnection();
      xOAuthAudit.connectionStarted({
        expectedUsername: EXPECTED_X_USERNAME,
        scopeCount: REQUIRED_X_OAUTH_SCOPES.length,
        expiresAt: result.expiresAt,
      });
      reply.json(result);
    } catch (error) {
      xOAuthAudit.connectionRejected(stableErrorCode(error));
      sendError(reply, error);
    }
  });
  router.get("/oauth/x/status", async (request, reply) => {
    try {
      await authorize(request);
      reply.json(await service.status());
    } catch (error) {
      sendError(reply, error);
    }
  });
  router.post("/oauth/x/refresh", async (request, reply) => {
    try {
      await authorize(request);
      const status = await service.refresh();
      xOAuthAudit.tokenRefreshed({
        username: status.username,
        accessTokenExpiresAt: status.accessTokenExpiresAt,
        refreshedAt: status.refreshedAt,
      });
      reply.json(status);
    } catch (error) {
      const errorCode = stableErrorCode(error, "x_token_refresh_failed");
      const candidateStatus = Number((error as { statusCode?: number } | null)?.statusCode || 500);
      const statusCode = candidateStatus >= 400 && candidateStatus <= 599 ? candidateStatus : 500;
      const detail = errorCode === "auth_required"
        ? "Operator authentication is required"
        : "X access-token refresh failed";
      xOAuthAudit.tokenRefreshFailed(errorCode);
      reply.status(statusCode).json({
        detail,
        code: errorCode,
      });
    }
  });
  router.delete("/oauth/x/connection", async (request, reply) => {
    try {
      await authorize(request);
      const status = await service.disconnect();
      xOAuthAudit.disconnected(status.expectedUsername);
      reply.json(status);
    } catch (error) {
      sendError(reply, error);
    }
  });
  return router;
}
