import { Router, type Request, type Response } from "express";
import { env } from "../config/env.js";
import { MongoPasskeyRepository } from "../infrastructure/mongodb/passkeyRepository.js";
import { SimpleWebAuthnAdapter } from "../infrastructure/webauthn/simpleWebAuthnAdapter.js";
import {
  InternalAuthError,
  isPrivateOrLoopbackRequest,
  type InternalAuthAuthenticateResult,
  type InternalAuthContext,
} from "../services/internalAuth.js";
import { internalAuthBoundary } from "../services/internalAuthBoundary.js";
import { PasskeyAuthApplicationService, PasskeyAuthError } from "../services/passkeyAuth/service.js";
import { FixedWindowRateLimiter } from "../security/fixedWindowRateLimiter.js";
import { canonicalizeClientIp } from "../security/clientIp.js";
import { auditUnexpectedPasskeyRouteFailure } from "../infrastructure/security/passkeyRouteAudit.js";
import { sendError } from "./http.js";

type PasskeyRouterDependencies = {
  getService: () => PasskeyAuthApplicationService;
  enabled: boolean;
  authorizeRequest(request: Request): Promise<InternalAuthContext>;
  issueSession(username: string, request: Request): Promise<InternalAuthAuthenticateResult>;
  isPrivateRequest(request: Request): boolean;
  assertStatusRequestAllowed(request: Request): void;
  assertCeremonyRequestAllowed(request: Request, ceremony: string): void;
};

type PasskeyRouterOverrides = Partial<PasskeyRouterDependencies> & {
  service?: PasskeyAuthApplicationService;
};

let singleton: PasskeyAuthApplicationService | null = null;
const statusRateLimiter = new FixedWindowRateLimiter(
  env.INTERNAL_AUTH_PASSKEY_RATE_LIMIT_MAX_REQUESTS,
  env.INTERNAL_AUTH_PASSKEY_RATE_LIMIT_WINDOW_SECONDS * 1000,
  env.INTERNAL_AUTH_PASSKEY_RATE_LIMIT_BLOCK_SECONDS * 1000,
);
const ceremonyRateLimiter = new FixedWindowRateLimiter(
  env.INTERNAL_AUTH_PASSKEY_RATE_LIMIT_MAX_REQUESTS,
  env.INTERNAL_AUTH_PASSKEY_RATE_LIMIT_WINDOW_SECONDS * 1000,
  env.INTERNAL_AUTH_PASSKEY_RATE_LIMIT_BLOCK_SECONDS * 1000,
);

function assertDefaultStatusRequestAllowed(request: Request): void {
  const clientIp = canonicalizeClientIp(request.ip || request.socket?.remoteAddress);
  const decision = statusRateLimiter.consume(clientIp);
  if (!decision.allowed) {
    throw routeError(
      429,
      "passkey_status_rate_limited",
      `Passkey status rate limit exceeded. Retry in ${decision.retryAfterSeconds}s`,
    );
  }
}

function assertDefaultCeremonyRequestAllowed(request: Request, ceremony: string): void {
  const clientIp = canonicalizeClientIp(request.ip || request.socket?.remoteAddress);
  const decision = ceremonyRateLimiter.consume(`${clientIp}:${ceremony}`);
  if (!decision.allowed) {
    throw routeError(
      429,
      "passkey_rate_limited",
      `Passkey ceremony rate limit exceeded. Retry in ${decision.retryAfterSeconds}s`,
    );
  }
}

function defaultService(): PasskeyAuthApplicationService {
  if (!singleton) {
    singleton = new PasskeyAuthApplicationService(
      new MongoPasskeyRepository(),
      new SimpleWebAuthnAdapter(),
      {
        username: String(env.INTERNAL_AUTH_USERNAME || ""),
        rpName: String(env.INTERNAL_AUTH_PASSKEY_RP_NAME || "Daily EV News Agent"),
        allowedOrigins: env.INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS,
        bootstrapEnabled: env.INTERNAL_AUTH_PASSKEY_BOOTSTRAP_ENABLED,
        challengeTtlMs: Math.max(
          30_000,
          Math.min(Number(env.INTERNAL_AUTH_PASSKEY_CHALLENGE_TTL_SECONDS || 120) * 1000, 300_000),
        ),
      },
    );
  }
  return singleton;
}

function routeError(statusCode: number, code: string, message: string) {
  return new PasskeyAuthError(statusCode, code, message);
}

function sendPasskeyRouteError(request: Request, reply: Response, error: unknown) {
  if (error instanceof PasskeyAuthError || error instanceof InternalAuthError) {
    return sendError(reply, error);
  }

  auditUnexpectedPasskeyRouteFailure(request);
  return reply.status(500).json({
    detail: "Passkey request failed",
    code: "passkey_internal_error",
  });
}

function browserOrigin(request: Request): string {
  const direct = String(request.headers.origin || "").trim().replace(/\/+$/, "");
  if (direct) return direct;
  const referer = String(request.headers.referer || "").trim();
  if (referer) {
    try {
      return new URL(referer).origin;
    } catch {
      throw routeError(400, "passkey_origin_invalid", "Browser origin is invalid");
    }
  }
  throw routeError(400, "passkey_origin_required", "Origin or Referer header is required for passkey ceremonies");
}

function statusOrigin(request: Request): string {
  try {
    return browserOrigin(request);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "passkey_origin_required") throw error;
    const dashboardOrigin = String(request.headers["x-passkey-origin"] || "").trim().replace(/\/+$/, "");
    if (dashboardOrigin) return dashboardOrigin;
    throw error;
  }
}

function contextFor(request: Request, dependencies: PasskeyRouterDependencies) {
  return {
    origin: browserOrigin(request),
    privateNetwork: dependencies.isPrivateRequest(request),
  };
}

function assertEnabled(dependencies: PasskeyRouterDependencies) {
  if (!dependencies.enabled) {
    throw routeError(404, "passkey_disabled", "Passkey authentication is disabled");
  }
}

function hasInternalSessionHeader(request: Request): boolean {
  if (String(request.headers["x-internal-authorization"] || "").trim()) return true;
  return !env.OAUTH2_DPOP_ENABLED && /^Bearer\s+/i.test(String(request.headers.authorization || "").trim());
}

export function createPasskeyAuthRouter(overrides: PasskeyRouterOverrides = {}) {
  const router = Router();
  const getService = overrides.getService || (overrides.service ? () => overrides.service! : defaultService);
  const dependencies: PasskeyRouterDependencies = {
    getService,
    enabled: overrides.enabled ?? env.INTERNAL_AUTH_PASSKEY_ENABLED,
    authorizeRequest: overrides.authorizeRequest || ((request) => internalAuthBoundary().authorizeRequest(request)),
    issueSession: overrides.issueSession || ((username, request) => (
      internalAuthBoundary().authenticatePasskeySubject(username, request)
    )),
    isPrivateRequest: overrides.isPrivateRequest || isPrivateOrLoopbackRequest,
    assertStatusRequestAllowed: overrides.assertStatusRequestAllowed || assertDefaultStatusRequestAllowed,
    assertCeremonyRequestAllowed: overrides.assertCeremonyRequestAllowed || assertDefaultCeremonyRequestAllowed,
  };

  router.get("/auth/passkeys", async (request, reply) => {
    try {
      assertEnabled(dependencies);
      const session = await dependencies.authorizeRequest(request);
      const service = dependencies.getService();
      if (session.username !== service.ownerUsername) {
        throw routeError(403, "passkey_subject_invalid", "Authenticated subject cannot manage passkeys");
      }
      const items = await service.listCredentials();
      reply.json({ items, configuredCount: items.length });
    } catch (error) {
      sendPasskeyRouteError(request, reply, error);
    }
  });

  router.delete("/auth/passkeys/:credentialId", async (request, reply) => {
    try {
      assertEnabled(dependencies);
      const session = await dependencies.authorizeRequest(request);
      const service = dependencies.getService();
      if (session.username !== service.ownerUsername) {
        throw routeError(403, "passkey_subject_invalid", "Authenticated subject cannot manage passkeys");
      }
      reply.json(await service.deleteCredential(request.params.credentialId));
    } catch (error) {
      sendPasskeyRouteError(request, reply, error);
    }
  });

  router.post("/auth/passkeys/enrollment-code/redeem", async (request, reply) => {
    try {
      assertEnabled(dependencies);
      dependencies.assertCeremonyRequestAllowed(request, "enrollment-code-redeem");
      const redeemed = await dependencies.getService().redeemEnrollmentCode({
        ...contextFor(request, dependencies),
        code: request.body?.code,
      });
      const session = await dependencies.issueSession(redeemed.username, request);
      reply.json({ ...redeemed, ...session, username: redeemed.username });
    } catch (error) {
      sendPasskeyRouteError(request, reply, error);
    }
  });

  router.get("/auth/passkeys/status", async (request, reply) => {
    try {
      assertEnabled(dependencies);
      dependencies.assertStatusRequestAllowed(request);
      reply.json(await dependencies.getService().status({
        origin: statusOrigin(request),
        privateNetwork: dependencies.isPrivateRequest(request),
      }));
    } catch (error) {
      sendPasskeyRouteError(request, reply, error);
    }
  });

  router.post("/auth/passkeys/registration/options", async (request, reply) => {
    try {
      assertEnabled(dependencies);
      dependencies.assertCeremonyRequestAllowed(request, "registration-options");
      const session = hasInternalSessionHeader(request) ? await dependencies.authorizeRequest(request) : undefined;
      reply.json(await dependencies.getService().createRegistrationOptions(
        contextFor(request, dependencies),
        session ? { username: session.username, jti: session.jti } : undefined,
      ));
    } catch (error) {
      sendPasskeyRouteError(request, reply, error);
    }
  });

  router.post("/auth/passkeys/registration/verify", async (request, reply) => {
    try {
      assertEnabled(dependencies);
      dependencies.assertCeremonyRequestAllowed(request, "registration-verify");
      const session = hasInternalSessionHeader(request) ? await dependencies.authorizeRequest(request) : undefined;
      reply.json(await dependencies.getService().verifyRegistration({
        ...contextFor(request, dependencies),
        challengeId: request.body?.challengeId,
        response: request.body?.response,
        displayName: request.body?.displayName,
        authenticatedSession: session ? { username: session.username, jti: session.jti } : undefined,
      }));
    } catch (error) {
      sendPasskeyRouteError(request, reply, error);
    }
  });

  router.post("/auth/passkeys/authentication/options", async (request, reply) => {
    try {
      assertEnabled(dependencies);
      dependencies.assertCeremonyRequestAllowed(request, "authentication-options");
      reply.json(await dependencies.getService().createAuthenticationOptions(contextFor(request, dependencies)));
    } catch (error) {
      sendPasskeyRouteError(request, reply, error);
    }
  });

  router.post("/auth/passkeys/authentication/verify", async (request, reply) => {
    try {
      assertEnabled(dependencies);
      dependencies.assertCeremonyRequestAllowed(request, "authentication-verify");
      const verified = await dependencies.getService().verifyAuthentication({
        ...contextFor(request, dependencies),
        challengeId: request.body?.challengeId,
        response: request.body?.response,
      });
      const session = await dependencies.issueSession(verified.username, request);
      reply.json({ ...verified, ...session, username: verified.username });
    } catch (error) {
      sendPasskeyRouteError(request, reply, error);
    }
  });

  router.post("/auth/passkeys/step-up", async (request, reply) => {
    try {
      assertEnabled(dependencies);
      const session = await dependencies.authorizeRequest(request);
      if (session.authenticationMethod !== "passkey") {
        throw routeError(403, "passkey_stepup_required", "Passkey step-up required for privileged operations");
      }
      const configuredFreshness = Number(
        process.env.VAULT_STEPUP_FRESHNESS_SECONDS ?? env.VAULT_STEPUP_FRESHNESS_SECONDS,
      );
      const maxFreshSeconds = Math.min(
        300,
        Math.max(30, Number.isFinite(configuredFreshness) ? configuredFreshness : env.VAULT_STEPUP_FRESHNESS_SECONDS),
      );
      const issuedEpochSec = Math.floor(Date.parse(String(session.issuedAt || "")) / 1000);
      const ageSeconds = Math.floor(Date.now() / 1000) - issuedEpochSec;
      if (!Number.isFinite(ageSeconds) || ageSeconds < 0 || ageSeconds > maxFreshSeconds) {
        throw routeError(403, "passkey_stepup_required", "Passkey step-up expired or outside freshness window");
      }
      const remaining = Math.max(1, maxFreshSeconds - ageSeconds);
      reply.setHeader("Cache-Control", "no-store");
      reply.json({
        ok: true,
        authenticationMethod: "passkey",
        stepUpFreshSeconds: remaining,
        expiresAt: new Date(Date.now() + remaining * 1000).toISOString(),
      });
    } catch (error) {
      sendPasskeyRouteError(request, reply, error);
    }
  });

  return router;
}
