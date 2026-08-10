import { Router } from "express";
import mongoose from "mongoose";
import { type SortOrder } from "../domain/persistence.js";
import { ArticleModel, LocalLlmChatSessionModel, LocalLlmPromptRunModel } from "../infrastructure/mongodb/models.js";
import { env } from "../config/env.js";
import { llmGatewayService } from "../services/llmGateway/index.js";
import { createApiError, findSensitivePaths, httpError, redactSensitive, sendError } from "./http.js";

function assertNoSecretsInJson(value: unknown, label: string) {
  const hits = findSensitivePaths(value);
  if (hits.length) throw new Error(`${label} appears to contain secrets (paths: ${hits.slice(0, 5).join(", ")}). Use Config & Secrets instead.`);
}

function truncateText(value: unknown, max = 8_000) {
  const text = String(value ?? "");
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

function articleSnapshot(article: Record<string, any> | null) {
  return article ? { id: String(article._id), title: String(article.title), url: String(article.url), topic: String(article.topic),
    publishedAt: article.publishedAt ?? null, summary: article.summary ?? null } : null;
}

function buildArticleContext(article: Record<string, any> | null) {
  if (!article) return "";
  const parts: string[] = [];
  if (article.title) parts.push(`TITLE: ${article.title}`);
  if (article.url) parts.push(`URL: ${article.url}`);
  if (article.publishedAt) parts.push(`PUBLISHED: ${new Date(article.publishedAt).toISOString()}`);
  if (article.topic) parts.push(`TOPIC: ${article.topic}`);
  if (article.language) parts.push(`LANGUAGE: ${article.language}`);
  if (article.summary) parts.push(`SUMMARY:\n${truncateText(article.summary, 2_000)}`);
  if (article.extractedFacts) parts.push(`EXTRACTED FACTS:\n${JSON.stringify(article.extractedFacts, null, 2)}`);
  if (article.entities) parts.push(`ENTITIES:\n${JSON.stringify(article.entities, null, 2)}`);
  if (article.fullText) parts.push(`FULL TEXT (truncated):\n${truncateText(article.fullText, 8_000)}`);
  return parts.join("\n\n");
}

type LocalPromptProvider = "local" | "huggingface";
function parseProvider(value: unknown): LocalPromptProvider { return String(value ?? "").trim().toLowerCase() === "huggingface" ? "huggingface" : "local"; }
function firstNonEmpty(...values: unknown[]): string {
  for (const value of values) {
    const normalized = String(value ?? "").trim();
    if (normalized) return normalized;
  }
  return "";
}
function ollamaChatEndpoint(baseUrl: string): string {
  const normalized = baseUrl.replace(/\/+$/, "");
  return /\/api\/(chat|generate)$/i.test(normalized) ? normalized : `${normalized}/api/chat`;
}
function resolveLocalRuntime(endpointUrl: unknown, model: unknown): { endpointUrl: string; model: string } {
  const configuredLocalEndpoint = firstNonEmpty(endpointUrl, env.LOCAL_LLM_BASE_URL);
  const configuredOllamaEndpoint = firstNonEmpty(env.OLLAMA_BASE_URL);
  const resolvedEndpointUrl = configuredLocalEndpoint
    || (configuredOllamaEndpoint ? ollamaChatEndpoint(configuredOllamaEndpoint) : "");
  const resolvedModel = firstNonEmpty(model, env.LOCAL_LLM_MODEL, env.OLLAMA_MODEL);
  if (!resolvedEndpointUrl) {
    throw createApiError(400, "Local model endpoint is not configured. Set LOCAL_LLM_BASE_URL or OLLAMA_BASE_URL.", "local_llm_endpoint_missing");
  }
  if (!resolvedModel) {
    throw createApiError(400, "Local model is not configured. Set LOCAL_LLM_MODEL or OLLAMA_MODEL.", "local_llm_model_missing");
  }
  return { endpointUrl: resolvedEndpointUrl, model: resolvedModel };
}
function parseSortDir(value: unknown): SortOrder { return String(value ?? "").trim().toLowerCase() === "asc" ? "asc" : "desc"; }
function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim(); return raw && allowed.has(raw) ? raw : fallback;
}

export function createLocalLlmRouter() {
  const router = Router();

  router.post("/local-llm/prompt", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as any;
      const articleId = body.articleId != null && body.articleId !== "" ? String(body.articleId) : null;
      const includeArticleContext = Boolean(body.includeArticleContext);
      const store = body.store == null ? true : Boolean(body.store);
      const systemPrompt = body.systemPrompt != null ? String(body.systemPrompt) : "";
      const userPrompt = String(body.userPrompt ?? body.prompt ?? "").trim();
      if (!userPrompt) return reply.status(400).json({ detail: "userPrompt is required" });
      assertNoSecretsInJson({ systemPrompt, userPrompt }, "Local LLM prompt");
      const temperature = body.temperature != null ? Number(body.temperature) : undefined;
      const maxTokens = body.maxTokens != null ? Number(body.maxTokens) : undefined;
      const endpointUrl = body.endpointUrl != null ? String(body.endpointUrl) : undefined;
      const model = body.model != null ? String(body.model) : undefined;
      const apiKey = body.apiKey != null ? String(body.apiKey) : undefined;
      const label = body.label != null ? String(body.label) : null;
      const provider = parseProvider(body.provider);
      const article = articleId && mongoose.isValidObjectId(articleId)
        ? await ArticleModel.findById(articleId).lean() as Record<string, any> | null : null;
      const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
      if (systemPrompt.trim()) messages.push({ role: "system", content: systemPrompt.trim() });
      if (includeArticleContext && article) messages.push({ role: "system", content: `ARTICLE CONTEXT:\n${buildArticleContext(article)}` });
      messages.push({ role: "user", content: userPrompt });
      const startedAt = Date.now();
      const localRuntime = provider === "local" ? resolveLocalRuntime(endpointUrl, model) : null;
      const resolvedEndpointUrl = provider === "huggingface"
        ? firstNonEmpty(endpointUrl, env.HUGGINGFACE_ENDPOINT_URL, "https://router.huggingface.co")
        : localRuntime!.endpointUrl;
      const resolvedModel = provider === "huggingface"
        ? firstNonEmpty(model, env.HUGGINGFACE_MODEL_ID)
        : localRuntime!.model;

      try {
        if (provider === "huggingface" && !resolvedModel.trim()) throw createApiError(400, "Hugging Face model is required", "hf_model_missing");
        if (provider === "huggingface" && !String(apiKey || env.HUGGINGFACE_API_KEY || "").trim()) {
          throw createApiError(400, "HUGGINGFACE_API_KEY is missing. Set it in Config & Secrets or choose provider=local.", "hf_api_key_missing");
        }
        const result = await llmGatewayService.runChat({
          provider, endpointUrl: resolvedEndpointUrl, apiKey, model: resolvedModel, messages, temperature, maxTokens,
          timeoutMs: env.LOCAL_LLM_TIMEOUT_SECONDS * 1_000,
          ...(provider === "huggingface" ? { topP: env.HUGGINGFACE_TOP_P, topK: env.HUGGINGFACE_TOP_K, minP: env.HUGGINGFACE_MIN_P } : {}),
        }).catch((error: unknown) => {
          const message = String(error instanceof Error ? error.message : error);
          if (provider === "local" && /econnrefused|connect\s+refused|connection\s+refused/i.test(message)) {
            throw createApiError(503, `Local model endpoint is unreachable at ${resolvedEndpointUrl || "LOCAL_LLM_BASE_URL"}.`, "local_llm_unreachable");
          }
          throw error;
        });
        const durationMs = result.durationMs ?? Date.now() - startedAt;
        const run = store ? await LocalLlmPromptRunModel.create({
          articleId: article ? article._id : null, articleSnapshot: articleSnapshot(article), label, status: "success", errorMessage: null,
          endpointUrl: String(result.endpointUrl || resolvedEndpointUrl), model: String(result.model || resolvedModel), systemPrompt: systemPrompt.trim() || null,
          userPrompt, includeArticleContext, temperature: Number.isFinite(temperature) ? temperature : null,
          maxTokens: Number.isFinite(maxTokens) ? Math.floor(maxTokens!) : null, request: redactSensitive(result.request),
          response: redactSensitive({ response: result.response, policyAudit: result.policyAudit ?? null }), responseText: result.content, durationMs,
        }) : null;
        reply.json({ run: run ? { id: run.get("id"), createdAt: run.get("createdAt") } : null, provider, model: result.model,
          output: { content: result.content, reasoning: result.reasoning }, policyAudit: result.policyAudit ?? null,
          durationMs, article: articleSnapshot(article) });
      } catch (error) {
        const normalized = httpError(error); const durationMs = Date.now() - startedAt;
        const run = store ? await LocalLlmPromptRunModel.create({
          articleId: article ? article._id : null, articleSnapshot: articleSnapshot(article), label, status: "error",
          errorMessage: String(redactSensitive(normalized.message)), endpointUrl: resolvedEndpointUrl, model: resolvedModel,
          systemPrompt: systemPrompt.trim() || null, userPrompt, includeArticleContext,
          temperature: Number.isFinite(temperature) ? temperature : null, maxTokens: Number.isFinite(maxTokens) ? Math.floor(maxTokens!) : null,
          request: redactSensitive({ provider, messages }), response: null, responseText: null, durationMs,
        }) : null;
        return reply.status(normalized.statusCode || 500).json({ detail: String(redactSensitive(normalized.message)),
          ...(normalized.code ? { code: normalized.code } : {}), run: run ? { id: run.get("id"), createdAt: run.get("createdAt") } : null, durationMs });
      }
    } catch (error) { sendError(reply, error); }
  });

  router.get("/local-llm/runs/page", async (request, reply) => {
    try {
      const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 200)); const offset = Math.max(0, Number(request.query.offset ?? 0));
      const sortBy = parseSortBy(request.query.sortBy, new Set(["createdAt", "durationMs", "id"]), "createdAt");
      const sortDir = parseSortDir(request.query.sortDir); const direction = sortDir === "asc" ? 1 : -1;
      const filter: Record<string, unknown> = {};
      if (request.query.articleId && mongoose.isValidObjectId(request.query.articleId)) filter.articleId = String(request.query.articleId);
      if (request.query.status) filter.status = String(request.query.status);
      const sort: Record<string, 1 | -1> = sortBy === "durationMs" ? { durationMs: direction, createdAt: -1, id: 1 } : { [sortBy]: direction, id: 1 };
      const [rows, total] = await Promise.all([
        LocalLlmPromptRunModel.find(filter).sort(sort).skip(offset).limit(limit).select({ request: 0, response: 0, systemPrompt: 0, userPrompt: 0 }).lean() as Promise<Array<Record<string, any>>>,
        LocalLlmPromptRunModel.countDocuments(filter),
      ]);
      reply.json({ items: rows.map((row) => ({ ...row, responsePreview: truncateText(row.responseText || "", 220), article: row.articleSnapshot })),
        total, limit, offset, sortBy, sortDir, hasMore: offset + rows.length < total });
    } catch (error) { sendError(reply, error); }
  });

  router.get("/local-llm/runs/:runId", async (request, reply) => {
    try {
      const row = await LocalLlmPromptRunModel.findOne({ id: String(request.params.runId || "") }).lean() as Record<string, any> | null;
      if (!row) return reply.status(404).json({ detail: "Local LLM run not found" });
      reply.json({ run: { ...row, request: redactSensitive(row.request), response: redactSensitive(row.response) }, article: row.articleSnapshot });
    } catch (error) { sendError(reply, error); }
  });

  router.post("/local-llm/sessions", async (request, reply) => {
    try {
      const body = (request.body ?? {}) as any; const articleId = body.articleId != null && body.articleId !== "" ? String(body.articleId) : null;
      const includeArticleContext = body.includeArticleContext == null ? true : Boolean(body.includeArticleContext);
      const provider = parseProvider(body.provider); const systemPrompt = body.systemPrompt != null ? String(body.systemPrompt) : "";
      assertNoSecretsInJson({ systemPrompt }, "Local LLM session");
      const article = articleId && mongoose.isValidObjectId(articleId) ? await ArticleModel.findById(articleId).lean() as Record<string, any> | null : null;
      const localRuntime = provider === "local" ? resolveLocalRuntime(body.endpointUrl, body.model) : null;
      const endpointUrl = provider === "huggingface"
        ? firstNonEmpty(body.endpointUrl, env.HUGGINGFACE_ENDPOINT_URL, "https://router.huggingface.co/v1")
        : localRuntime!.endpointUrl;
      const model = provider === "huggingface"
        ? firstNonEmpty(body.model, env.HUGGINGFACE_MODEL_ID)
        : localRuntime!.model;
      if (!model) return reply.status(400).json({ detail: "Hugging Face model is required", code: "hf_model_missing" });
      const title = String(body.title || "").trim() || (article ? `Chat: ${truncateText(article.title, 64)}` : "Local LLM Chat");
      const session = await LocalLlmChatSessionModel.create({ title, articleId: article ? article._id : null,
        articleSnapshot: articleSnapshot(article), endpointUrl, model, systemPrompt: systemPrompt.trim() || null,
        articleContext: includeArticleContext && article ? buildArticleContext(article) : null, messages: [] });
      reply.json({ session: session.toObject() });
    } catch (error) { sendError(reply, error); }
  });

  router.get("/local-llm/sessions/page", async (request, reply) => {
    try {
      const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 200)); const offset = Math.max(0, Number(request.query.offset ?? 0));
      const sortBy = parseSortBy(request.query.sortBy, new Set(["updatedAt", "createdAt", "id"]), "updatedAt");
      const sortDir = parseSortDir(request.query.sortDir); const filter: Record<string, unknown> = {};
      if (request.query.articleId && mongoose.isValidObjectId(request.query.articleId)) filter.articleId = String(request.query.articleId);
      const direction = sortDir === "asc" ? 1 : -1;
      const [rows, total] = await Promise.all([
        LocalLlmChatSessionModel.find(filter).sort({ [sortBy]: direction, id: 1 }).skip(offset).limit(limit)
          .select({ articleContext: 0, systemPrompt: 0, messages: 0 }).lean() as Promise<Array<Record<string, any>>>,
        LocalLlmChatSessionModel.countDocuments(filter),
      ]);
      const counts = rows.length ? await LocalLlmChatSessionModel.aggregate<{ _id: string; count: number }>([
        { $match: { id: { $in: rows.map((row) => row.id) } } }, { $project: { _id: "$id", count: { $size: "$messages" } } },
      ]) : [];
      const countById = new Map(counts.map((item) => [item._id, item.count]));
      reply.json({ items: rows.map((row) => ({ ...row, messageCount: countById.get(row.id) ?? 0, article: row.articleSnapshot })),
        total, limit, offset, sortBy, sortDir, hasMore: offset + rows.length < total });
    } catch (error) { sendError(reply, error); }
  });

  router.get("/local-llm/sessions/:sessionId", async (request, reply) => {
    try {
      const session = await LocalLlmChatSessionModel.findOne({ id: String(request.params.sessionId || "") }).lean() as Record<string, any> | null;
      if (!session) return reply.status(404).json({ detail: "Local LLM session not found" });
      reply.json({ session: { ...session, messages: undefined, articleContext: session.articleContext ? truncateText(session.articleContext, 12_000) : null },
        messages: (session.messages || []).map((message: any) => ({ ...message, request: redactSensitive(message.request), response: redactSensitive(message.response) })),
        article: session.articleSnapshot });
    } catch (error) { sendError(reply, error); }
  });

  router.post("/local-llm/sessions/:sessionId/messages", async (request, reply) => {
    try {
      const id = String(request.params.sessionId || ""); const body = (request.body ?? {}) as any;
      const content = String(body.content ?? "").trim(); if (!content) return reply.status(400).json({ detail: "content is required" });
      assertNoSecretsInJson({ content }, "Local LLM chat message");
      const userMessage = { role: "user", content, createdAt: new Date() };
      const session = await LocalLlmChatSessionModel.findOneAndUpdate({ id }, { $push: { messages: { $each: [userMessage], $slice: -200 } } }, { returnDocument: "after" }).lean() as Record<string, any> | null;
      if (!session) return reply.status(404).json({ detail: "Local LLM session not found" });
      const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
      if (session.systemPrompt) messages.push({ role: "system", content: session.systemPrompt });
      if (session.articleContext) messages.push({ role: "system", content: `ARTICLE CONTEXT:\n${truncateText(session.articleContext, 12_000)}` });
      for (const message of session.messages || []) if (message.role === "user" || message.role === "assistant") messages.push({ role: message.role, content: message.content });
      const provider = String(session.endpointUrl || "").toLowerCase().includes("huggingface") ? "huggingface" : "local";
      const completion = await llmGatewayService.runChat({ provider, endpointUrl: session.endpointUrl || undefined,
        apiKey: provider === "huggingface" ? String(env.HUGGINGFACE_API_KEY || "") : undefined, model: session.model || undefined,
        messages, temperature: body.temperature == null ? undefined : Number(body.temperature), maxTokens: body.maxTokens == null ? undefined : Number(body.maxTokens),
        timeoutMs: env.LOCAL_LLM_TIMEOUT_SECONDS * 1_000,
        ...(provider === "huggingface" ? { topP: env.HUGGINGFACE_TOP_P, topK: env.HUGGINGFACE_TOP_K, minP: env.HUGGINGFACE_MIN_P } : {}),
      });
      const assistant = { role: "assistant", content: completion.content, request: redactSensitive(completion.request),
        response: redactSensitive({ response: completion.response, policyAudit: completion.policyAudit ?? null }), durationMs: completion.durationMs, createdAt: new Date() };
      const updated = await LocalLlmChatSessionModel.findOneAndUpdate({ id }, { $push: { messages: { $each: [assistant], $slice: -200 } } }, { returnDocument: "after" }).lean() as Record<string, any>;
      const savedAssistant = (updated.messages || [])[updated.messages.length - 1];
      reply.json({ assistant: { ...savedAssistant, request: undefined, response: undefined }, output: { content: completion.content, reasoning: completion.reasoning },
        policyAudit: completion.policyAudit ?? null, durationMs: completion.durationMs });
    } catch (error) { sendError(reply, error); }
  });

  return router;
}
