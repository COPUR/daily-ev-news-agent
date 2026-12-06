import { Router, type Request } from "express";
import type { InternalAuthContext } from "../services/internalAuthBoundary.js";
import { channelModeService } from "../services/channels/index.js";
import { platformAdminService } from "../services/platformAdmin/index.js";
import { sendError } from "./http.js";

export type ChannelsRouterDependencies = {
  authorizeOperatorAccess?: (request: Request) => Promise<InternalAuthContext>;
  authorizeOwnerAccess?: (request: Request) => Promise<InternalAuthContext>;
  service?: ReturnType<typeof channelModeService>;
};

export function createChannelsRouter(deps: ChannelsRouterDependencies = {}) {
  const router = Router();
  const resolveService = () => deps.service ?? channelModeService();
  const authorizeOperator = deps.authorizeOperatorAccess
    ?? ((request: Request) => platformAdminService().authorizeOperatorAccess(request));
  const authorizeOwner = deps.authorizeOwnerAccess
    ?? ((request: Request) => platformAdminService().authorizeOwnerAccess(request));

  router.get("/channels", async (request, reply) => {
    try {
      await authorizeOperator(request);
      const channels = await resolveService().listChannels();
      reply.json({ channels });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/channels/:platform/switch", async (request, reply) => {
    try {
      const auth = await authorizeOwner(request);
      const body = (request.body ?? {}) as Record<string, unknown>;
      const result = await resolveService().switchChannelMode({
        platformRaw: String(request.params.platform || ""),
        modeRaw: String(body.mode ?? "live"),
        actor: auth.username,
        role: auth.role,
        reason: typeof body.reason === "string" ? body.reason : null,
      });
      reply.json(result);
    } catch (error) {
      sendError(reply, error);
    }
  });

  return router;
}
