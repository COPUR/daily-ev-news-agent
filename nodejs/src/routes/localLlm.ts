import { Router, type Request, type Response } from "express";
import mongoose from "mongoose";
import { type SortOrder } from "../domain/persistence.js";
import { ArticleModel, LocalLlmChatSessionModel, LocalLlmPromptRunModel } from "../infrastructure/mongodb/models.js";
import { env } from "../config/env.js";
import { llmGatewayService } from "../services/llmGateway/index.js";
import {
  LLM_GATEWAY_MAX_INPUT_CHARACTERS,
  LLM_GATEWAY_MAX_OUTPUT_TOKENS,
} from "../services/llmGateway/limits.js";
import {
  authorizeLlmEndpoint,
  isConfiguredLlmEndpoint,
  isOfficialHuggingFaceEndpoint,
} from "../services/llmGateway/endpointPolicy.js";
import { createApiError, findSensitivePaths, httpError, redactSensitive, sendError } from "./http.js";
import { canonicalizeClientIp } from "../security/clientIp.js";
import {
  LlmHttpInvocationGuard,
  LlmInvocationLimitError,
} from "../security/llmInvocationGuard.js";
import {
  deriveLocalLlmOwnerId,
  LOCAL_LLM_SINGLE_OPERATOR_OWNER_ID,
} from "../services/llmGateway/ownership.js";

const LOCAL_LLM_MAX_USER_PROMPT_CHARACTERS = 20_000;
const LOCAL_LLM_MAX_SYSTEM_PROMPT_CHARACTERS = 8_000;
const LOCAL_LLM_MAX_STORED_MESSAGES = 24;
const LOCAL_LLM_HISTORY_CHARACTER_BUDGET = 30_000;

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
  return truncateText(parts.join("\n\n"), Math.min(18_000, LLM_GATEWAY_MAX_INPUT_CHARACTERS));
}

type LocalPromptProvider = "local" | "huggingface";
function parseProvider(value: unknown): LocalPromptProvider {
  const normalized = String(value ?? "local").trim().toLowerCase() || "local";
  if (normalized !== "local" && normalized !== "huggingface") {
    throw createApiError(400, "provider must be local or huggingface", "llm_provider_invalid");
  }
  return normalized;
}

function boundedText(value: unknown, label: string, maxCharacters: number, required = false): string {
  if (typeof value !== "string" && value != null) {
    throw createApiError(400, `${label} must be a string`, "llm_input_invalid");
  }
  const text = String(value ?? "").trim();
  if (required && !text) throw createApiError(400, `${label} is required`, "llm_input_required");
  if (text.length > maxCharacters) {
    throw createApiError(413, `${label} exceeds ${maxCharacters} characters`, "llm_input_too_large");
  }
  return text;
}

function boundedMaxTokens(value: unknown): number {
  const parsed = value == null ? LLM_GATEWAY_MAX_OUTPUT_TOKENS : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > LLM_GATEWAY_MAX_OUTPUT_TOKENS) {
    throw createApiError(
      400,
      `maxTokens must be an integer between 1 and ${LLM_GATEWAY_MAX_OUTPUT_TOKENS}`,
      "llm_max_tokens_invalid",
    );
  }
  return parsed;
}

function boundedTemperature(value: unknown): number | undefined {
  if (value == null) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2) {
    throw createApiError(400, "temperature must be between 0 and 2", "llm_temperature_invalid");
  }
  return parsed;
}

function assertNoInlineCredential(body: Record<string, unknown>) {
  if (body.apiKey != null && String(body.apiKey).trim()) {
    throw createApiError(
      400,
      "Inline model credentials are forbidden; use the server-side secret store.",
      "llm_inline_credential_forbidden",
    );
  }
}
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
function assertConfiguredModel(requestedModel: unknown, configuredModels: unknown[], provider: LocalPromptProvider): string {
  const configured = [...new Set(configuredModels.map((item) => String(item ?? "").trim()).filter(Boolean))];
  const requested = String(requestedModel ?? "").trim();
  if (requested && !configured.includes(requested)) {
    throw createApiError(
      400,
      `Requested ${provider} model is not in the server-side allowlist.`,
      "llm_model_not_allowed",
    );
  }
  const resolved = requested || configured[0] || "";
  if (!resolved) {
    throw createApiError(400, `${provider} model is not configured.`, "llm_model_missing");
  }
  return resolved;
}
function resolveLocalRuntime(endpointUrl: unknown, model: unknown): { endpointUrl: string; model: string } {
  const configuredLocalEndpoint = firstNonEmpty(endpointUrl, env.LOCAL_LLM_BASE_URL);
  const configuredOllamaEndpoint = firstNonEmpty(env.OLLAMA_BASE_URL);
  const resolvedEndpointUrl = configuredLocalEndpoint
    || (configuredOllamaEndpoint ? ollamaChatEndpoint(configuredOllamaEndpoint) : "");
  const configuredLocalModel = String(env.LOCAL_LLM_MODEL || "").trim();
  const resolvedModel = assertConfiguredModel(
    model,
    [configuredLocalModel && configuredLocalModel !== "local-model" ? configuredLocalModel : "", env.OLLAMA_MODEL, configuredLocalModel],
    "local",
  );
  if (!resolvedEndpointUrl) {
    throw createApiError(400, "Local model endpoint is not configured. Set LOCAL_LLM_BASE_URL or OLLAMA_BASE_URL.", "local_llm_endpoint_missing");
  }
  return { endpointUrl: resolvedEndpointUrl, model: resolvedModel };
}

function resolveHuggingFaceModel(model: unknown): string {
  return assertConfiguredModel(model, [env.HUGGINGFACE_MODEL_ID], "huggingface");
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

function withoutPersistenceOwner(row: Record<string, any>): Record<string, any> {
  const { ownerId: _ownerId, ...safe } = row;
  return safe;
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

function boundedConversationHistory(
  rawMessages: unknown,
): Array<{ role: "user" | "assistant"; content: string }> {
  const source = Array.isArray(rawMessages) ? rawMessages : [];
  const selected: Array<{ role: "user" | "assistant"; content: string }> = [];
  let characters = 0;
  for (let index = source.length - 1; index >= 0 && selected.length < LOCAL_LLM_MAX_STORED_MESSAGES; index -= 1) {
    const raw = source[index] as Record<string, unknown> | null;
    const role = raw?.role;
    if (role !== "user" && role !== "assistant") continue;
    const content = String(raw?.content ?? "").trim();
    if (!content) continue;
    if (content.length > LOCAL_LLM_MAX_USER_PROMPT_CHARACTERS) continue;
    if (characters + content.length > LOCAL_LLM_HISTORY_CHARACTER_BUDGET) break;
    characters += content.length;
    selected.push({ role, content });
  }
  return selected.reverse();
}
function resolvePersistedProvider(session: Record<string, any>): LocalPromptProvider {
  const stored = String(session.provider || "").trim().toLowerCase();
  if (stored === "local" || stored === "huggingface") return stored;

  const endpointUrl = String(session.endpointUrl || "").trim();
  if (
    isOfficialHuggingFaceEndpoint(endpointUrl)
    || isConfiguredLlmEndpoint({
      kind: "huggingface",
      endpointUrl,
      configuredEndpointUrls: [env.HUGGINGFACE_ENDPOINT_URL || ""],
    })
  ) {
    return "huggingface";
  }
  if (isConfiguredLlmEndpoint({
    kind: "local",
    endpointUrl,
    configuredEndpointUrls: [env.LOCAL_LLM_BASE_URL, env.OLLAMA_BASE_URL],
  })) {
    return "local";
  }
  throw createApiError(
    409,
    "Legacy LLM session provider cannot be classified safely; recreate the session.",
    "llm_session_provider_missing",
  );
}
function parseSortDir(value: unknown): SortOrder { return String(value ?? "").trim().toLowerCase() === "asc" ? "asc" : "desc"; }
function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim(); return raw && allowed.has(raw) ? raw : fallback;
}

export function createLocalLlmRouter() {
  const router = Router();
  const invocationGuard = new LlmHttpInvocationGuard();

  router.post("/local-llm/prompt", async (request, reply) => {
    try {
      const ownerId = persistenceOwnerId(request);
      const body = (request.body ?? {}) as Record<string, unknown>;
      assertNoInlineCredential(body);
      const articleId = body.articleId != null && body.articleId !== "" ? String(body.articleId) : null;
      const includeArticleContext = Boolean(body.includeArticleContext);
      const store = body.store == null ? true : Boolean(body.store);
      const systemPrompt = boundedText(body.systemPrompt, "systemPrompt", LOCAL_LLM_MAX_SYSTEM_PROMPT_CHARACTERS);
      const userPrompt = boundedText(
        body.userPrompt ?? body.prompt,
        "userPrompt",
        LOCAL_LLM_MAX_USER_PROMPT_CHARACTERS,
        true,
      );
      assertNoSecretsInJson({ systemPrompt, userPrompt }, "Local LLM prompt");
      const temperature = boundedTemperature(body.temperature);
      const maxTokens = boundedMaxTokens(body.maxTokens);
      const endpointUrl = body.endpointUrl != null ? String(body.endpointUrl) : undefined;
      const model = body.model != null ? String(body.model) : undefined;
      const label = body.label == null ? null : boundedText(body.label, "label", 120);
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
        ? resolveHuggingFaceModel(model)
        : localRuntime!.model;

      try {
        if (provider === "huggingface" && !resolvedModel.trim()) throw createApiError(400, "Hugging Face model is required", "hf_model_missing");
        if (provider === "huggingface" && !String(env.HUGGINGFACE_API_KEY || "").trim()) {
          throw createApiError(400, "HUGGINGFACE_API_KEY is missing. Set it in Config & Secrets or choose provider=local.", "hf_api_key_missing");
        }
        const result = await runGuardedLlm(invocationGuard, request, reply, () => llmGatewayService.runChat({
          provider, endpointUrl: resolvedEndpointUrl, model: resolvedModel, messages, temperature, maxTokens,
          timeoutMs: env.LOCAL_LLM_TIMEOUT_SECONDS * 1_000,
          ...(provider === "huggingface" ? { topP: env.HUGGINGFACE_TOP_P, topK: env.HUGGINGFACE_TOP_K, minP: env.HUGGINGFACE_MIN_P } : {}),
        })).catch((error: unknown) => {
          const message = String(error instanceof Error ? error.message : error);
          if (provider === "local" && /econnrefused|connect\s+refused|connection\s+refused/i.test(message)) {
            throw createApiError(503, `Local model endpoint is unreachable at ${resolvedEndpointUrl || "LOCAL_LLM_BASE_URL"}.`, "local_llm_unreachable");
          }
          throw error;
        });
        const durationMs = result.durationMs ?? Date.now() - startedAt;
        const run = store ? await LocalLlmPromptRunModel.create({
          ownerId,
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
          ownerId,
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
      const ownerId = persistenceOwnerId(request);
      const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 200)); const offset = Math.max(0, Number(request.query.offset ?? 0));
      const sortBy = parseSortBy(request.query.sortBy, new Set(["createdAt", "durationMs", "id"]), "createdAt");
      const sortDir = parseSortDir(request.query.sortDir); const direction = sortDir === "asc" ? 1 : -1;
      const filter: Record<string, unknown> = { ownerId };
      if (request.query.articleId && mongoose.isValidObjectId(request.query.articleId)) filter.articleId = String(request.query.articleId);
      if (request.query.status) filter.status = String(request.query.status);
      const sort: Record<string, 1 | -1> = sortBy === "durationMs" ? { durationMs: direction, createdAt: -1, id: 1 } : { [sortBy]: direction, id: 1 };
      const [rows, total] = await Promise.all([
        LocalLlmPromptRunModel.find(filter).sort(sort).skip(offset).limit(limit).select({ request: 0, response: 0, systemPrompt: 0, userPrompt: 0 }).lean() as Promise<Array<Record<string, any>>>,
        LocalLlmPromptRunModel.countDocuments(filter),
      ]);
      reply.json({ items: rows.map((row) => ({ ...withoutPersistenceOwner(row), responsePreview: truncateText(row.responseText || "", 220), article: row.articleSnapshot })),
        total, limit, offset, sortBy, sortDir, hasMore: offset + rows.length < total });
    } catch (error) { sendError(reply, error); }
  });

  router.get("/local-llm/runs/:runId", async (request, reply) => {
    try {
      const ownerId = persistenceOwnerId(request);
      const row = await LocalLlmPromptRunModel.findOne({
        id: String(request.params.runId || ""),
        ownerId,
      }).lean() as Record<string, any> | null;
      if (!row) return reply.status(404).json({ detail: "Local LLM run not found" });
      reply.json({ run: { ...withoutPersistenceOwner(row), request: redactSensitive(row.request), response: redactSensitive(row.response) }, article: row.articleSnapshot });
    } catch (error) { sendError(reply, error); }
  });

  router.post("/local-llm/sessions", async (request, reply) => {
    try {
      const ownerId = persistenceOwnerId(request);
      const body = (request.body ?? {}) as Record<string, unknown>;
      assertNoInlineCredential(body);
      const articleId = body.articleId != null && body.articleId !== "" ? String(body.articleId) : null;
      const includeArticleContext = body.includeArticleContext == null ? true : Boolean(body.includeArticleContext);
      const provider = parseProvider(body.provider);
      const systemPrompt = boundedText(body.systemPrompt, "systemPrompt", LOCAL_LLM_MAX_SYSTEM_PROMPT_CHARACTERS);
      assertNoSecretsInJson({ systemPrompt }, "Local LLM session");
      const article = articleId && mongoose.isValidObjectId(articleId) ? await ArticleModel.findById(articleId).lean() as Record<string, any> | null : null;
      const localRuntime = provider === "local" ? resolveLocalRuntime(body.endpointUrl, body.model) : null;
      const endpointUrl = provider === "huggingface"
        ? firstNonEmpty(body.endpointUrl, env.HUGGINGFACE_ENDPOINT_URL, "https://router.huggingface.co/v1")
        : localRuntime!.endpointUrl;
      const model = provider === "huggingface"
        ? resolveHuggingFaceModel(body.model)
        : localRuntime!.model;
      if (!model) return reply.status(400).json({ detail: "Hugging Face model is required", code: "hf_model_missing" });
      await authorizeLlmEndpoint({
        kind: provider,
        endpointUrl,
        configuredEndpointUrls: provider === "huggingface"
          ? [env.HUGGINGFACE_ENDPOINT_URL || ""]
          : [env.LOCAL_LLM_BASE_URL, env.OLLAMA_BASE_URL, ollamaChatEndpoint(env.OLLAMA_BASE_URL)],
        allowConfiguredPrivateNetwork: provider === "local",
      });
      const title = boundedText(body.title, "title", 120)
        || (article ? `Chat: ${truncateText(article.title, 64)}` : "Local LLM Chat");
      const session = await LocalLlmChatSessionModel.create({ ownerId, title, articleId: article ? article._id : null, provider,
        articleSnapshot: articleSnapshot(article), endpointUrl, model, systemPrompt: systemPrompt.trim() || null,
        articleContext: includeArticleContext && article ? buildArticleContext(article) : null, messages: [] });
      reply.json({ session: withoutPersistenceOwner(session.toObject()) });
    } catch (error) { sendError(reply, error); }
  });

  router.get("/local-llm/sessions/page", async (request, reply) => {
    try {
      const ownerId = persistenceOwnerId(request);
      const limit = Math.max(1, Math.min(Number(request.query.limit ?? 50), 200)); const offset = Math.max(0, Number(request.query.offset ?? 0));
      const sortBy = parseSortBy(request.query.sortBy, new Set(["updatedAt", "createdAt", "id"]), "updatedAt");
      const sortDir = parseSortDir(request.query.sortDir); const filter: Record<string, unknown> = { ownerId };
      if (request.query.articleId && mongoose.isValidObjectId(request.query.articleId)) filter.articleId = String(request.query.articleId);
      const direction = sortDir === "asc" ? 1 : -1;
      const [rows, total] = await Promise.all([
        LocalLlmChatSessionModel.find(filter).sort({ [sortBy]: direction, id: 1 }).skip(offset).limit(limit)
          .select({ articleContext: 0, systemPrompt: 0, messages: 0 }).lean() as Promise<Array<Record<string, any>>>,
        LocalLlmChatSessionModel.countDocuments(filter),
      ]);
      const counts = rows.length ? await LocalLlmChatSessionModel.aggregate<{ _id: string; count: number }>([
        { $match: { ownerId, id: { $in: rows.map((row) => row.id) } } }, { $project: { _id: "$id", count: { $size: "$messages" } } },
      ]) : [];
      const countById = new Map(counts.map((item) => [item._id, item.count]));
      reply.json({ items: rows.map((row) => ({ ...withoutPersistenceOwner(row), messageCount: countById.get(row.id) ?? 0, article: row.articleSnapshot })),
        total, limit, offset, sortBy, sortDir, hasMore: offset + rows.length < total });
    } catch (error) { sendError(reply, error); }
  });

  router.get("/local-llm/sessions/:sessionId", async (request, reply) => {
    try {
      const ownerId = persistenceOwnerId(request);
      const session = await LocalLlmChatSessionModel.findOne({
        id: String(request.params.sessionId || ""),
        ownerId,
      }).lean() as Record<string, any> | null;
      if (!session) return reply.status(404).json({ detail: "Local LLM session not found" });
      reply.json({ session: { ...withoutPersistenceOwner(session), messages: undefined, articleContext: session.articleContext ? truncateText(session.articleContext, 12_000) : null },
        messages: (session.messages || []).map((message: any) => ({ ...message, request: redactSensitive(message.request), response: redactSensitive(message.response) })),
        article: session.articleSnapshot });
    } catch (error) { sendError(reply, error); }
  });

  router.post("/local-llm/sessions/:sessionId/messages", async (request, reply) => {
    try {
      const id = String(request.params.sessionId || "");
      const ownerId = persistenceOwnerId(request);
      const body = (request.body ?? {}) as Record<string, unknown>;
      assertNoInlineCredential(body);
      const content = boundedText(
        body.content,
        "content",
        LOCAL_LLM_MAX_USER_PROMPT_CHARACTERS,
        true,
      );
      const temperature = boundedTemperature(body.temperature);
      const maxTokens = boundedMaxTokens(body.maxTokens);
      assertNoSecretsInJson({ content }, "Local LLM chat message");
      await runGuardedLlm(invocationGuard, request, reply, async () => {
        const userMessage = { role: "user", content, createdAt: new Date() };
        const session = await LocalLlmChatSessionModel.findOneAndUpdate(
          { id, ownerId },
          { $push: { messages: { $each: [userMessage], $slice: -LOCAL_LLM_MAX_STORED_MESSAGES } } },
          { returnDocument: "after" },
        ).lean() as Record<string, any> | null;
        if (!session) {
          reply.status(404).json({ detail: "Local LLM session not found" });
          return;
        }
        const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
        if (session.systemPrompt) messages.push({ role: "system", content: session.systemPrompt });
        if (session.articleContext) messages.push({ role: "system", content: `ARTICLE CONTEXT:\n${truncateText(session.articleContext, 12_000)}` });
        messages.push(...boundedConversationHistory(session.messages));
        const provider = resolvePersistedProvider(session);
        const model = provider === "huggingface"
          ? resolveHuggingFaceModel(session.model)
          : assertConfiguredModel(session.model, [env.LOCAL_LLM_MODEL, env.OLLAMA_MODEL], "local");
        const completion = await llmGatewayService.runChat({
          provider, endpointUrl: session.endpointUrl || undefined, model,
          messages, temperature, maxTokens,
          timeoutMs: env.LOCAL_LLM_TIMEOUT_SECONDS * 1_000,
          ...(provider === "huggingface" ? { topP: env.HUGGINGFACE_TOP_P, topK: env.HUGGINGFACE_TOP_K, minP: env.HUGGINGFACE_MIN_P } : {}),
        });
        const assistant = { role: "assistant", content: completion.content, request: redactSensitive(completion.request),
          response: redactSensitive({ response: completion.response, policyAudit: completion.policyAudit ?? null }), durationMs: completion.durationMs, createdAt: new Date() };
        const updated = await LocalLlmChatSessionModel.findOneAndUpdate(
          { id, ownerId },
          { $push: { messages: { $each: [assistant], $slice: -LOCAL_LLM_MAX_STORED_MESSAGES } } },
          { returnDocument: "after" },
        ).lean() as Record<string, any> | null;
        if (!updated) {
          reply.status(404).json({ detail: "Local LLM session not found" });
          return;
        }
        const savedAssistant = (updated.messages || [])[updated.messages.length - 1];
        reply.json({ assistant: { ...savedAssistant, request: undefined, response: undefined }, output: { content: completion.content, reasoning: completion.reasoning },
          policyAudit: completion.policyAudit ?? null, durationMs: completion.durationMs });
      });
    } catch (error) { sendError(reply, error); }
  });

  return router;
}
