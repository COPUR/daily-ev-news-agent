import { Router, type Request } from "express";
import { internalAuthBoundary } from "../services/internalAuthBoundary.js";
import { platformAdminService } from "../services/platformAdmin/index.js";
import { ALL_SOCIAL_PROVIDERS, type SocialProviderId } from "../services/socialVault/ports.js";
import {
  SocialVaultService,
  VaultError,
  socialVaultService,
} from "../services/socialVault/index.js";
import { sendError } from "./http.js";

const DEFAULT_STEPUP_FRESHNESS_SECONDS = 300;

export interface SocialVaultRouteAuth {
  authorizeAdmin(request: Request): Promise<void>;
  requireStepUp(request: Request, action: string): Promise<{ actorOpId: string }>;
}

function resolveProviderId(raw: unknown): SocialProviderId {
  const candidate = String(raw || "").trim() as SocialProviderId;
  if (!ALL_SOCIAL_PROVIDERS.includes(candidate)) {
    throw new VaultError(`Unsupported social provider '${candidate}'`, "unknown_provider", 404);
  }
  return candidate;
}

function defaultStepUpFreshnessSeconds(): number {
  const configured = Number(process.env.VAULT_STEPUP_FRESHNESS_SECONDS || DEFAULT_STEPUP_FRESHNESS_SECONDS);
  return Number.isFinite(configured) && configured > 0
    ? Math.min(configured, DEFAULT_STEPUP_FRESHNESS_SECONDS)
    : DEFAULT_STEPUP_FRESHNESS_SECONDS;
}

function defaultRouteAuth(): SocialVaultRouteAuth {
  return {
    authorizeAdmin: (request) => platformAdminService().authorizeSecretAdminAccess(request),
    requireStepUp: async (request, action) => {
      const ctx = await internalAuthBoundary().authorizeRequest(request);
      if (ctx.authenticationMethod !== "passkey") {
        throw new VaultError(
          `Passkey step-up required for vault ${action}`,
          "passkey_stepup_required",
          403,
        );
      }
      const issuedEpochSec = Math.floor(Date.parse(ctx.issuedAt) / 1000);
      const ageSeconds = Math.floor(Date.now() / 1000) - issuedEpochSec;
      if (!Number.isFinite(ageSeconds) || ageSeconds < 0 || ageSeconds > defaultStepUpFreshnessSeconds()) {
        throw new VaultError(
          `Passkey step-up expired or skewed for vault ${action}`,
          "passkey_stepup_required",
          403,
        );
      }
      return { actorOpId: `op_${ctx.username}` };
    },
  };
}

export function createSocialVaultRouter(
  service: SocialVaultService = socialVaultService(),
  auth: SocialVaultRouteAuth = defaultRouteAuth(),
) {
  const router = Router();

  router.get("/vault/providers", async (request, reply) => {
    try {
      await auth.authorizeAdmin(request);
      reply.setHeader("Cache-Control", "no-store");
      reply.json({ providers: await service.listProviders() });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/vault/providers/:providerId/connect", async (request, reply) => {
    try {
      await auth.authorizeAdmin(request);
      const { actorOpId } = await auth.requireStepUp(request, "connect");
      const providerId = resolveProviderId(request.params.providerId);
      reply.setHeader("Cache-Control", "no-store");
      reply.json(await service.startConnect({ providerId, actorOpId }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/vault/providers/:providerId/callback", async (request, reply) => {
    try {
      await auth.authorizeAdmin(request);
      const { actorOpId } = await auth.requireStepUp(request, "connect_callback");
      const providerId = resolveProviderId(request.params.providerId);
      const body = (request.body ?? {}) as { code?: unknown; state?: unknown };
      const code = String(body.code ?? "").trim();
      const state = String(body.state ?? "").trim();
      if (!code || !state) {
        throw new VaultError("OAuth code and state are required", "invalid_oauth_callback", 400);
      }
      reply.setHeader("Cache-Control", "no-store");
      reply.json(await service.completeCallback({ providerId, code, state, actorOpId }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/vault/providers/:providerId/refresh", async (request, reply) => {
    try {
      await auth.authorizeAdmin(request);
      const { actorOpId } = await auth.requireStepUp(request, "refresh");
      const providerId = resolveProviderId(request.params.providerId);
      reply.setHeader("Cache-Control", "no-store");
      reply.json(
        await service.refreshConnection({
          providerId,
          actorOpId,
          actorAuthMethod: "passkey_stepup",
        }),
      );
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.delete("/vault/providers/:providerId/connection", async (request, reply) => {
    try {
      await auth.authorizeAdmin(request);
      const { actorOpId } = await auth.requireStepUp(request, "revoke");
      const providerId = resolveProviderId(request.params.providerId);
      reply.setHeader("Cache-Control", "no-store");
      reply.json(await service.revokeConnection({ providerId, actorOpId }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/vault/audits", async (request, reply) => {
    try {
      await auth.authorizeAdmin(request);
      const limit = Number(request.query.limit ?? 50);
      reply.setHeader("Cache-Control", "no-store");
      reply.json({ audits: await service.listAuditEntries(limit) });
    } catch (error) {
      sendError(reply, error);
    }
  });

  return router;
}
