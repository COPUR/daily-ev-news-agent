import { Router, type Request, type Response } from "express";
import { env } from "../config/env.js";
import { canonicalizeClientIp } from "../security/clientIp.js";
import {
  LlmHttpInvocationGuard,
  LlmInvocationLimitError,
} from "../security/llmInvocationGuard.js";
import {
  deriveLocalLlmOwnerId,
  LOCAL_LLM_SINGLE_OPERATOR_OWNER_ID,
} from "../services/llmGateway/ownership.js";
import {
  localLlmWorkspaceService,
  type LocalLlmWorkspaceService,
} from "../services/localLlmWorkspace/index.js";
import { createApiError, sendError } from "./http.js";

export interface LocalLlmRouterDependencies {
  service?: Pick<
    LocalLlmWorkspaceService,
    | "runPrompt"
    | "listPromptRunsPage"
    | "getPromptRunById"
    | "createChatSession"
    | "listChatSessionsPage"
    | "getChatSessionById"
    | "postChatMessage"
  >;
}

function invocationPrincipal(request: Request): string {
  if (request.oauth?.subject && request.oauth.clientId) {
    return `oauth:${request.oauth.clientId}:${request.oauth.subject}`;
  }
  return `network:${canonicalizeClientIp(request.ip || request.socket?.remoteAddress)}`;
}

function persistenceOwnerId(request: Request): string {
  if (request.oauth) {
    try {
      return deriveLocalLlmOwnerId({
        issuer: String(env.OAUTH2_ISSUER_URL || ""),
        clientId: request.oauth.clientId,
        subject: request.oauth.subject,
      });
    } catch {
      throw createApiError(
        401,
        "Authenticated OAuth context is invalid for Local LLM persistence.",
        "llm_owner_invalid",
      );
    }
  }
  if (env.OAUTH2_DPOP_ENABLED) {
    throw createApiError(
      401,
      "Authenticated OAuth context is required for Local LLM persistence.",
      "llm_owner_required",
    );
  }
  // OAuth-disabled mode is intentionally a single-operator local deployment.
  // Do not use an IP address as identity: NAT/proxy peers would share data and
  // address changes would orphan the operator's own history.
  return LOCAL_LLM_SINGLE_OPERATOR_OWNER_ID;
}

async function runGuardedLlm<T>(
  guard: LlmHttpInvocationGuard,
  request: Request,
  reply: Response,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await guard.run(invocationPrincipal(request), operation);
  } catch (error) {
    if (error instanceof LlmInvocationLimitError) {
      reply.setHeader("Retry-After", String(error.retryAfterSeconds));
    }
    throw error;
  }
}

export function createLocalLlmRouter(dependencies: LocalLlmRouterDependencies = {}) {
  const router = Router();
  const invocationGuard = new LlmHttpInvocationGuard();
  const resolveService = () => dependencies.service ?? localLlmWorkspaceService();

  router.post("/local-llm/prompt", async (request, reply) => {
    try {
      const ownerId = persistenceOwnerId(request);
      const outcome = await resolveService().runPrompt({
        ownerId,
        body: (request.body ?? {}) as Record<string, unknown>,
        runGuarded: (operation) => runGuardedLlm(invocationGuard, request, reply, operation),
      });
      reply.status(outcome.statusCode).json(outcome.payload);
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/local-llm/runs/page", async (request, reply) => {
    try {
      const ownerId = persistenceOwnerId(request);
      reply.json(await resolveService().listPromptRunsPage({
        ownerId,
        limit: request.query.limit,
        offset: request.query.offset,
        sortBy: request.query.sortBy,
        sortDir: request.query.sortDir,
        articleId: request.query.articleId,
        status: request.query.status,
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/local-llm/runs/:runId", async (request, reply) => {
    try {
      const ownerId = persistenceOwnerId(request);
      const result = await resolveService().getPromptRunById(String(request.params.runId || ""), ownerId);
      if (!result) return reply.status(404).json({ detail: "Local LLM run not found" });
      reply.json(result);
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/local-llm/sessions", async (request, reply) => {
    try {
      const ownerId = persistenceOwnerId(request);
      reply.json(await resolveService().createChatSession(ownerId, (request.body ?? {}) as Record<string, unknown>));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/local-llm/sessions/page", async (request, reply) => {
    try {
      const ownerId = persistenceOwnerId(request);
      reply.json(await resolveService().listChatSessionsPage({
        ownerId,
        limit: request.query.limit,
        offset: request.query.offset,
        sortBy: request.query.sortBy,
        sortDir: request.query.sortDir,
        articleId: request.query.articleId,
      }));
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/local-llm/sessions/:sessionId", async (request, reply) => {
    try {
      const ownerId = persistenceOwnerId(request);
      const result = await resolveService().getChatSessionById(String(request.params.sessionId || ""), ownerId);
      if (!result) return reply.status(404).json({ detail: "Local LLM session not found" });
      reply.json(result);
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/local-llm/sessions/:sessionId/messages", async (request, reply) => {
    try {
      const sessionId = String(request.params.sessionId || "");
      const ownerId = persistenceOwnerId(request);
      const result = await resolveService().postChatMessage({
        sessionId,
        ownerId,
        body: (request.body ?? {}) as Record<string, unknown>,
        runGuarded: (operation) => runGuardedLlm(invocationGuard, request, reply, operation),
      });
      if (!result) return reply.status(404).json({ detail: "Local LLM session not found" });
      reply.json(result);
    } catch (error) {
      sendError(reply, error);
    }
  });

  return router;
}
