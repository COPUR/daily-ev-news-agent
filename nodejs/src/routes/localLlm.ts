import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { env } from "../config/env.js";
import { prisma } from "../db/client.js";
import { llmGatewayService } from "../services/llmGateway/index.js";
import {
  createApiError,
  findSensitivePaths,
  httpError,
  parseJson,
  redactSensitive,
  sendError,
  stringifyJson,
} from "./http.js";

function assertNoSecretsInJson(value: unknown, label: string) {
  const hits = findSensitivePaths(value);
  if (hits.length > 0) {
    const preview = hits.slice(0, 5).join(", ");
    throw new Error(
      `${label} appears to contain secrets (paths: ${preview}${hits.length > 5 ? ", ..." : ""}). ` +
      "Do not store secrets in source config/auth. Use Config & Secrets (.env) instead.",
    );
  }
}

function truncateText(value: unknown, max = 8000) {
  const text = String(value ?? "");
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)) + "…";
}

function buildArticleContext(article: any) {
  const parts: string[] = [];
  if (article?.title) parts.push(`TITLE: ${article.title}`);
  if (article?.url) parts.push(`URL: ${article.url}`);
  if (article?.publishedAt) parts.push(`PUBLISHED: ${new Date(article.publishedAt).toISOString()}`);
  if (article?.topic) parts.push(`TOPIC: ${article.topic}`);
  if (article?.language) parts.push(`LANGUAGE: ${article.language}`);
  if (article?.summary) parts.push(`SUMMARY:\n${truncateText(article.summary, 2000)}`);

  const facts = parseJson(article?.extractedFactsJson, null);
  const entities = parseJson(article?.entitiesJson, null);
  if (facts) parts.push(`EXTRACTED_FACTS_JSON:\n${JSON.stringify(facts, null, 2)}`);
  if (entities) parts.push(`ENTITIES_JSON:\n${JSON.stringify(entities, null, 2)}`);

  if (article?.fullText) parts.push(`FULL_TEXT (truncated):\n${truncateText(article.fullText, 8000)}`);
  return parts.join("\n\n");
}

type LocalPromptProvider = "local" | "huggingface";

function parseLocalPromptProvider(value: unknown): LocalPromptProvider {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "huggingface" ? "huggingface" : "local";
}

function parseSortDir(value: unknown): Prisma.SortOrder {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "asc" ? "asc" : "desc";
}

function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim();
  return raw && allowed.has(raw) ? raw : fallback;
}

export function createLocalLlmRouter() {
  const router = Router();

  router.post("/local-llm/prompt", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as any;
      const articleId = body.articleId != null && body.articleId !== "" ? Number(body.articleId) : null;
      const includeArticleContext = Boolean(body.includeArticleContext);
      // Default to non-persistent runs to reduce sensitive data-at-rest risk.
      const store = body.store == null ? false : Boolean(body.store);

      const systemPrompt = body.systemPrompt != null ? String(body.systemPrompt) : "";
      const userPrompt = String(body.userPrompt ?? body.prompt ?? "").trim();
      if (!userPrompt) {
        return reply.status(400).json({ detail: "userPrompt is required" });
      }

      assertNoSecretsInJson({ systemPrompt, userPrompt }, "Local LLM prompt");

      const temperature = body.temperature != null ? Number(body.temperature) : undefined;
      const maxTokens = body.maxTokens != null ? Number(body.maxTokens) : undefined;
      const endpointUrl = body.endpointUrl != null ? String(body.endpointUrl) : undefined;
      const model = body.model != null ? String(body.model) : undefined;
      const apiKey = body.apiKey != null ? String(body.apiKey) : undefined;
      const label = body.label != null ? String(body.label) : null;
      const provider = parseLocalPromptProvider(body.provider);

      const article = articleId && Number.isFinite(articleId)
        ? await prisma.article.findUnique({ where: { id: articleId } })
        : null;

      const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
      if (systemPrompt.trim()) {
        messages.push({ role: "system", content: systemPrompt.trim() });
      }
      if (includeArticleContext && article) {
        messages.push({ role: "system", content: `ARTICLE CONTEXT:\n${buildArticleContext(article)}` });
      }
      messages.push({ role: "user", content: userPrompt });

      const startedAt = Date.now();
      try {
        const resolvedEndpointUrl =
          provider === "huggingface"
            ? String(endpointUrl || env.HUGGINGFACE_ENDPOINT_URL || "https://router.huggingface.co")
            : String(endpointUrl || env.LOCAL_LLM_BASE_URL || "");
        const resolvedModel =
          provider === "huggingface"
            ? String(model || env.HUGGINGFACE_MODEL_ID || "")
            : String(model || env.LOCAL_LLM_MODEL || "");

        if (provider === "huggingface") {
          const hfApiKey = String(apiKey || env.HUGGINGFACE_API_KEY || "").trim();
          if (!resolvedModel.trim()) {
            throw createApiError(400, "Hugging Face model is required", "hf_model_missing");
          }
          if (!hfApiKey) {
            throw createApiError(
              400,
              "HUGGINGFACE_API_KEY is missing. Set it in Config & Secrets or choose provider=local.",
              "hf_api_key_missing",
            );
          }
        }

        const result = await llmGatewayService.runChat({
          provider: provider === "huggingface" ? "huggingface" : "local",
          endpointUrl,
          apiKey,
          model,
          messages,
          temperature,
          maxTokens,
          timeoutMs: env.LOCAL_LLM_TIMEOUT_SECONDS * 1000,
          ...(provider === "huggingface"
            ? {
                topP: env.HUGGINGFACE_TOP_P,
                topK: env.HUGGINGFACE_TOP_K,
                minP: env.HUGGINGFACE_MIN_P,
              }
            : {}),
        }).catch((error: unknown) => {
          const message = String(error instanceof Error ? error.message : error);
          if (
            provider !== "huggingface" &&
            /econnrefused|connect\s+refused|connection\s+refused/i.test(message)
          ) {
            const target = String(endpointUrl || env.LOCAL_LLM_BASE_URL || "").trim() || "LOCAL_LLM_BASE_URL";
            throw createApiError(
              503,
              `Local model endpoint is unreachable at ${target}. Start your local model server, or switch provider to huggingface with HUGGINGFACE_API_KEY.`,
              "local_llm_unreachable",
            );
          }
          throw error;
        });

        const durationMs = result.durationMs ?? (Date.now() - startedAt);

        const run = store
          ? await prisma.localLlmPromptRun.create({
            data: {
              articleId: article ? article.id : null,
              label,
              status: "success",
              errorMessage: null,
              endpointUrl: String(result.endpointUrl || resolvedEndpointUrl),
              model: String(result.model || resolvedModel),
              systemPrompt: systemPrompt.trim() || null,
              userPrompt,
              includeArticleContext,
              temperature: typeof temperature === "number" && Number.isFinite(temperature) ? temperature : null,
              maxTokens: typeof maxTokens === "number" && Number.isFinite(maxTokens) ? Math.floor(maxTokens) : null,
              requestJson: stringifyJson(redactSensitive(result.request)),
              responseJson: stringifyJson(redactSensitive({
                response: result.response,
                policy_audit: result.policyAudit ?? null,
              })),
              responseText: result.content,
              durationMs,
            },
          })
          : null;

        reply.json({
          run: run ? { id: run.id, createdAt: run.createdAt } : null,
          provider,
          model: result.model,
          output: { content: result.content, reasoning: result.reasoning },
          policyAudit: result.policyAudit ?? null,
          durationMs,
          article: article ? { id: article.id, title: article.title, url: article.url } : null,
        });
      } catch (error) {
        const message = String(error instanceof Error ? error.message : error);
        const durationMs = Date.now() - startedAt;
        const normalizedError = httpError(error);
        const run = store
          ? await prisma.localLlmPromptRun.create({
            data: {
              articleId: article ? article.id : null,
              label,
              status: "error",
              errorMessage: String(redactSensitive(normalizedError.message || message)),
              endpointUrl:
                provider === "huggingface"
                  ? String(endpointUrl || env.HUGGINGFACE_ENDPOINT_URL || "https://router.huggingface.co")
                  : String(endpointUrl || env.LOCAL_LLM_BASE_URL || ""),
              model:
                provider === "huggingface"
                  ? String(model || env.HUGGINGFACE_MODEL_ID || "")
                  : String(model || env.LOCAL_LLM_MODEL || ""),
              systemPrompt: systemPrompt.trim() || null,
              userPrompt,
              includeArticleContext,
              temperature: typeof temperature === "number" && Number.isFinite(temperature) ? temperature : null,
              maxTokens: typeof maxTokens === "number" && Number.isFinite(maxTokens) ? Math.floor(maxTokens) : null,
              requestJson: stringifyJson(redactSensitive({ provider, messages })),
              responseJson: null,
              responseText: null,
              durationMs,
            },
          })
          : null;

        return reply.status(normalizedError.statusCode || 500).json({
          detail: String(redactSensitive(normalizedError.message || message)),
          ...(normalizedError.code ? { code: normalizedError.code } : {}),
          run: run ? { id: run.id, createdAt: run.createdAt } : null,
          durationMs,
        });
      }
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/local-llm/runs/page", async (request, reply) => {
    try {
      const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 200));
      const offset = Math.max(0, Number(request.query.offset ?? 0));
      const articleId = request.query.articleId != null ? Number(request.query.articleId) : undefined;
      const status = request.query.status ? String(request.query.status) : undefined;
      const sortBy = parseSortBy(request.query.sortBy, new Set(["createdAt", "durationMs", "id"]), "createdAt");
      const sortDir = parseSortDir(request.query.sortDir);

      const where: Prisma.LocalLlmPromptRunWhereInput = {};
      if (Number.isFinite(articleId as any)) where.articleId = articleId;
      if (status) where.status = status;

      const orderBy: Prisma.LocalLlmPromptRunOrderByWithRelationInput[] = [];
      if (sortBy === "durationMs") {
        orderBy.push({ durationMs: sortDir }, { createdAt: "desc" }, { id: "asc" });
      } else if (sortBy === "id") {
        orderBy.push({ id: sortDir });
      } else {
        orderBy.push({ createdAt: sortDir }, { id: "asc" });
      }

      const [rows, total] = await Promise.all([
        prisma.localLlmPromptRun.findMany({
          where,
          orderBy,
          take: limit,
          skip: offset,
          include: { article: { select: { id: true, title: true, url: true, topic: true, publishedAt: true } } },
        }),
        prisma.localLlmPromptRun.count({ where }),
      ]);

      reply.json({
        items: rows.map((row) => ({
          id: row.id,
          articleId: row.articleId,
          label: row.label,
          status: row.status,
          endpointUrl: row.endpointUrl,
          model: row.model,
          durationMs: row.durationMs,
          createdAt: row.createdAt,
          responsePreview: truncateText(row.responseText || "", 220),
          article: row.article,
        })),
        total,
        limit,
        offset,
        sortBy,
        sortDir,
        hasMore: offset + rows.length < total,
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/local-llm/runs/:runId", async (request, reply) => {
    try {
      const id = String(request.params.runId || "");
      const row = await prisma.localLlmPromptRun.findUnique({
        where: { id },
        include: { article: { select: { id: true, title: true, url: true, topic: true, publishedAt: true } } },
      });
      if (!row) return reply.status(404).json({ detail: "Local LLM run not found" });

      reply.json({
        run: {
          ...row,
          requestJson: redactSensitive(parseJson(row.requestJson, null)),
          responseJson: redactSensitive(parseJson(row.responseJson, null)),
        },
        article: row.article,
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/local-llm/sessions", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as any;
      const articleId = body.articleId != null && body.articleId !== "" ? Number(body.articleId) : null;
      const includeArticleContext = body.includeArticleContext == null ? true : Boolean(body.includeArticleContext);
      const provider = parseLocalPromptProvider(body.provider);

      const systemPrompt = body.systemPrompt != null ? String(body.systemPrompt) : "";
      const titleRaw = body.title != null ? String(body.title).trim() : "";
      assertNoSecretsInJson({ systemPrompt }, "Local LLM session");

      const article = articleId && Number.isFinite(articleId)
        ? await prisma.article.findUnique({ where: { id: articleId } })
        : null;

      const endpointUrl = body.endpointUrl != null
        ? String(body.endpointUrl)
        : provider === "huggingface"
          ? String(env.HUGGINGFACE_ENDPOINT_URL || "https://router.huggingface.co/v1")
          : String(env.LOCAL_LLM_BASE_URL || "");
      const model = body.model != null
        ? String(body.model)
        : provider === "huggingface"
          ? String(env.HUGGINGFACE_MODEL_ID || "")
          : String(env.LOCAL_LLM_MODEL || "");

      const title = titleRaw || (article ? `Chat: ${truncateText(article.title, 64)}` : "Local LLM Chat");
      const session = await prisma.localLlmChatSession.create({
        data: {
          title,
          articleId: article ? article.id : null,
          endpointUrl: String(endpointUrl || ""),
          model: String(model || ""),
          systemPrompt: systemPrompt.trim() || null,
          articleContext: includeArticleContext && article ? buildArticleContext(article) : null,
        },
      });

      reply.json({ session });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/local-llm/sessions/page", async (request, reply) => {
    try {
      const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 200));
      const offset = Math.max(0, Number(request.query.offset ?? 0));
      const articleId = request.query.articleId != null ? Number(request.query.articleId) : undefined;
      const sortBy = parseSortBy(request.query.sortBy, new Set(["updatedAt", "createdAt", "id"]), "updatedAt");
      const sortDir = parseSortDir(request.query.sortDir);

      const where: Prisma.LocalLlmChatSessionWhereInput = {};
      if (Number.isFinite(articleId as any)) where.articleId = articleId;

      const orderBy: Prisma.LocalLlmChatSessionOrderByWithRelationInput[] = [];
      if (sortBy === "createdAt") {
        orderBy.push({ createdAt: sortDir }, { id: "asc" });
      } else if (sortBy === "id") {
        orderBy.push({ id: sortDir });
      } else {
        orderBy.push({ updatedAt: sortDir }, { id: "asc" });
      }

      const [rows, total] = await Promise.all([
        prisma.localLlmChatSession.findMany({
          where,
          orderBy,
          take: limit,
          skip: offset,
          include: {
            _count: { select: { messages: true } },
            article: { select: { id: true, title: true, url: true, topic: true, publishedAt: true } },
          },
        }),
        prisma.localLlmChatSession.count({ where }),
      ]);

      reply.json({
        items: rows.map((row) => ({
          id: row.id,
          title: row.title,
          articleId: row.articleId,
          endpointUrl: row.endpointUrl,
          model: row.model,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          messageCount: (row as any)._count?.messages ?? 0,
          article: row.article,
        })),
        total,
        limit,
        offset,
        sortBy,
        sortDir,
        hasMore: offset + rows.length < total,
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.get("/local-llm/sessions/:sessionId", async (request, reply) => {
    try {
      const id = String(request.params.sessionId || "");
      const session = await prisma.localLlmChatSession.findUnique({
        where: { id },
        include: {
          messages: { orderBy: { createdAt: "asc" } },
          article: { select: { id: true, title: true, url: true, topic: true, publishedAt: true, summary: true } },
        },
      });
      if (!session) return reply.status(404).json({ detail: "Local LLM session not found" });

      reply.json({
        session: {
          ...session,
          articleContext: session.articleContext ? truncateText(session.articleContext, 12000) : null,
        },
        messages: (session.messages || []).map((msg) => ({
          ...msg,
          requestJson: redactSensitive(parseJson(msg.requestJson, null)),
          responseJson: redactSensitive(parseJson(msg.responseJson, null)),
        })),
        article: session.article,
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  router.post("/local-llm/sessions/:sessionId/messages", async (request, reply) => {
    try {
      const id = String(request.params.sessionId || "");
      const body = (request.body ?? {}) as any;
      const content = String(body.content ?? "").trim();
      if (!content) return reply.status(400).json({ detail: "content is required" });

      assertNoSecretsInJson({ content }, "Local LLM chat message");

      const temperature = body.temperature != null ? Number(body.temperature) : undefined;
      const maxTokens = body.maxTokens != null ? Number(body.maxTokens) : undefined;

      const session = await prisma.localLlmChatSession.findUnique({ where: { id } });
      if (!session) return reply.status(404).json({ detail: "Local LLM session not found" });

      await prisma.localLlmChatMessage.create({
        data: {
          sessionId: session.id,
          role: "user",
          content,
        },
      });

      const history = await prisma.localLlmChatMessage.findMany({
        where: { sessionId: session.id },
        orderBy: { createdAt: "asc" },
      });

      const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
      if (session.systemPrompt) {
        messages.push({ role: "system", content: session.systemPrompt });
      }
      if (session.articleContext) {
        messages.push({ role: "system", content: `ARTICLE CONTEXT:\n${truncateText(session.articleContext, 12000)}` });
      }
      for (const msg of history) {
        if (msg.role === "user" || msg.role === "assistant") {
          messages.push({ role: msg.role as any, content: msg.content });
        }
      }

      const sessionProvider = String(session.endpointUrl || "").toLowerCase().includes("huggingface")
        ? "huggingface"
        : "local";
      const completion = await llmGatewayService.runChat({
        provider: sessionProvider === "huggingface" ? "huggingface" : "local",
        endpointUrl: session.endpointUrl || undefined,
        apiKey: sessionProvider === "huggingface" ? String(env.HUGGINGFACE_API_KEY || "") : undefined,
        model: session.model || undefined,
        messages,
        temperature,
        maxTokens,
        timeoutMs: env.LOCAL_LLM_TIMEOUT_SECONDS * 1000,
        ...(sessionProvider === "huggingface"
          ? {
              topP: env.HUGGINGFACE_TOP_P,
              topK: env.HUGGINGFACE_TOP_K,
              minP: env.HUGGINGFACE_MIN_P,
            }
          : {}),
      });

      const assistant = await prisma.localLlmChatMessage.create({
        data: {
          sessionId: session.id,
          role: "assistant",
          content: completion.content,
          requestJson: stringifyJson(redactSensitive(completion.request)),
          responseJson: stringifyJson(redactSensitive({
            response: completion.response,
            policy_audit: completion.policyAudit ?? null,
          })),
          durationMs: completion.durationMs,
        },
      });

      reply.json({
        assistant: {
          ...assistant,
          requestJson: undefined,
          responseJson: undefined,
        },
        output: { content: completion.content, reasoning: completion.reasoning },
        policyAudit: completion.policyAudit ?? null,
        durationMs: completion.durationMs,
      });
    } catch (error) {
      sendError(reply, error);
    }
  });

  return router;
}
