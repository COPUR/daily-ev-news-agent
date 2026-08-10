import { Router, type Request } from "express";
import { env } from "../config/env.js";
import { MongoPasskeyRepository } from "../infrastructure/mongodb/passkeyRepository.js";
import { SimpleWebAuthnAdapter } from "../infrastructure/webauthn/simpleWebAuthnAdapter.js";
import {
  authenticatePasskeySubject,
  authorizeRequest,
  isPrivateOrLoopbackRequest,
  type InternalAuthAuthenticateResult,
  type InternalAuthContext,
} from "../services/internalAuth.js";
import { PasskeyAuthApplicationService } from "../services/passkeyAuth/service.js";
import { sendError } from "./http.js";

type PasskeyRouterDependencies = {
  service: PasskeyAuthApplicationService;
  enabled: boolean;
  authorizeRequest(request: Request): Promise<InternalAuthContext | { username: string }>;
  issueSession(username: string, request: Request): Promise<InternalAuthAuthenticateResult>;
  isPrivateRequest(request: Request): boolean;
};

let singleton: PasskeyAuthApplicationService | null = null;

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
  return Object.assign(new Error(message), { statusCode, code });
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

export function createPasskeyAuthRouter(overrides: Partial<PasskeyRouterDependencies> = {}) {
  const router = Router();
  const dependencies: PasskeyRouterDependencies = {
    service: overrides.service || defaultService(),
    enabled: overrides.enabled ?? env.INTERNAL_AUTH_PASSKEY_ENABLED,
    authorizeRequest: overrides.authorizeRequest || authorizeRequest,
    issueSession: overrides.issueSession || authenticatePasskeySubject,
    isPrivateRequest: overrides.isPrivateRequest || isPrivateOrLoopbackRequest,
  };

  router.get("/auth/passkeys/status", async (request, reply) => {
    try {
      assertEnabled(dependencies);
      reply.json(await dependencies.service.status({
        origin: statusOrigin(request),
        privateNetwork: dependencies.isPrivateRequest(request),
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/auth/passkeys/registration/options", async (request, reply) => {
    try {
      assertEnabled(dependencies);
      const authorization = String(request.headers.authorization || "").trim();
      const subject = authorization ? (await dependencies.authorizeRequest(request)).username : undefined;
      reply.json(await dependencies.service.createRegistrationOptions(contextFor(request, dependencies), subject));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/auth/passkeys/registration/verify", async (request, reply) => {
    try {
      assertEnabled(dependencies);
      reply.json(await dependencies.service.verifyRegistration({
        ...contextFor(request, dependencies),
        challengeId: request.body?.challengeId,
        response: request.body?.response,
        displayName: request.body?.displayName,
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/auth/passkeys/authentication/options", async (request, reply) => {
    try {
      assertEnabled(dependencies);
      reply.json(await dependencies.service.createAuthenticationOptions(contextFor(request, dependencies)));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/auth/passkeys/authentication/verify", async (request, reply) => {
    try {
      assertEnabled(dependencies);
      const verified = await dependencies.service.verifyAuthentication({
        ...contextFor(request, dependencies),
        challengeId: request.body?.challengeId,
        response: request.body?.response,
      });
      const session = await dependencies.issueSession(verified.username, request);
      reply.json({ ...verified, ...session, username: verified.username });
    } catch (error) {
      sendError(reply, error);
    }
  });

  return router;
}
