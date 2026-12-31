import type { SortOrder } from "../../domain/persistence.js";
import { env } from "../../config/env.js";
import { findSensitivePathsEvidence, redactHttpResponseEvidence } from "../../infrastructure/http/responseRedaction.js";
import { llmGatewayService } from "../llmGateway/index.js";
import {
  LLM_GATEWAY_MAX_INPUT_CHARACTERS,
  LLM_GATEWAY_MAX_OUTPUT_TOKENS,
} from "../llmGateway/limits.js";
import {
  authorizeLlmEndpoint,
  isConfiguredLlmEndpoint,
  isOfficialHuggingFaceEndpoint,
} from "../llmGateway/endpointPolicy.js";
import type { LocalLlmWorkspaceRepositoryPort } from "./ports.js";

const LOCAL_LLM_MAX_USER_PROMPT_CHARACTERS = 20_000;
const LOCAL_LLM_MAX_SYSTEM_PROMPT_CHARACTERS = 8_000;
const LOCAL_LLM_MAX_STORED_MESSAGES = 24;
const LOCAL_LLM_HISTORY_CHARACTER_BUDGET = 30_000;

export class LocalLlmWorkspaceError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "LocalLlmWorkspaceError";
  }
}

type LocalPromptProvider = "local" | "huggingface";

function normalizeError(error: unknown): { statusCode: number; message: string; code: string | null } {
  const message = String(redactHttpResponseEvidence(String(error instanceof Error ? error.message : error)));
  const statusCode = Number((error as { statusCode?: number } | null | undefined)?.statusCode || 0);
  const code = String((error as { code?: string } | null | undefined)?.code || "").trim() || null;
  if (statusCode >= 400 && statusCode <= 599) {
    return { statusCode, message, code };
  }
  const lower = message.toLowerCase();
  const fallbackStatus = lower.includes("not found") ? 404 : 400;
  return { statusCode: fallbackStatus, message, code };
}

function assertNoSecretsInJson(value: unknown, label: string) {
  const hits = findSensitivePathsEvidence(value);
  if (hits.length) {
    throw new LocalLlmWorkspaceError(
      400,
      `${label} appears to contain secrets (paths: ${hits.slice(0, 5).join(", ")}). Use Config & Secrets instead.`,
      "llm_secret_forbidden",
    );
  }
}

function truncateText(value: unknown, max = 8_000) {
  const text = String(value ?? "");
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

function articleSnapshot(article: Record<string, any> | null) {
  return article
    ? {
      id: String(article._id),
      title: String(article.title),
      url: String(article.url),
      topic: String(article.topic),
      publishedAt: article.publishedAt ?? null,
      summary: article.summary ?? null,
    }
    : null;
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

function parseProvider(value: unknown): LocalPromptProvider {
  const normalized = String(value ?? "local").trim().toLowerCase() || "local";
  if (normalized !== "local" && normalized !== "huggingface") {
    throw new LocalLlmWorkspaceError(400, "provider must be local or huggingface", "llm_provider_invalid");
  }
  return normalized;
}

function boundedText(value: unknown, label: string, maxCharacters: number, required = false): string {
  if (typeof value !== "string" && value != null) {
    throw new LocalLlmWorkspaceError(400, `${label} must be a string`, "llm_input_invalid");
  }
  const text = String(value ?? "").trim();
  if (required && !text) throw new LocalLlmWorkspaceError(400, `${label} is required`, "llm_input_required");
  if (text.length > maxCharacters) {
    throw new LocalLlmWorkspaceError(413, `${label} exceeds ${maxCharacters} characters`, "llm_input_too_large");
  }
  return text;
}

function boundedMaxTokens(value: unknown): number {
  const parsed = value == null ? LLM_GATEWAY_MAX_OUTPUT_TOKENS : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > LLM_GATEWAY_MAX_OUTPUT_TOKENS) {
    throw new LocalLlmWorkspaceError(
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
    throw new LocalLlmWorkspaceError(400, "temperature must be between 0 and 2", "llm_temperature_invalid");
  }
  return parsed;
}

function assertNoInlineCredential(body: Record<string, unknown>) {
  if (body.apiKey != null && String(body.apiKey).trim()) {
    throw new LocalLlmWorkspaceError(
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
    throw new LocalLlmWorkspaceError(
      400,
      `Requested ${provider} model is not in the server-side allowlist.`,
      "llm_model_not_allowed",
    );
  }
  const resolved = requested || configured[0] || "";
  if (!resolved) {
    throw new LocalLlmWorkspaceError(400, `${provider} model is not configured.`, "llm_model_missing");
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
    throw new LocalLlmWorkspaceError(
      400,
      "Local model endpoint is not configured. Set LOCAL_LLM_BASE_URL or OLLAMA_BASE_URL.",
      "local_llm_endpoint_missing",
    );
  }
  return { endpointUrl: resolvedEndpointUrl, model: resolvedModel };
}

function resolveHuggingFaceModel(model: unknown): string {
  return assertConfiguredModel(model, [env.HUGGINGFACE_MODEL_ID], "huggingface");
}

function withoutPersistenceOwner(row: Record<string, any>): Record<string, any> {
  const { ownerId: _ownerId, ...safe } = row;
  return safe;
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
  throw new LocalLlmWorkspaceError(
    409,
    "Legacy LLM session provider cannot be classified safely; recreate the session.",
    "llm_session_provider_missing",
  );
}

function parseSortDir(value: unknown): SortOrder {
  return String(value ?? "").trim().toLowerCase() === "asc" ? "asc" : "desc";
}

function parseSortBy(value: unknown, allowed: Set<string>, fallback: string): string {
  const raw = String(value ?? "").trim();
  return raw && allowed.has(raw) ? raw : fallback;
}

export class LocalLlmWorkspaceService {
  constructor(private readonly repository: LocalLlmWorkspaceRepositoryPort) {}

  async runPrompt(args: {
    ownerId: string;
    body: Record<string, unknown>;
    runGuarded: <T>(operation: () => Promise<T>) => Promise<T>;
  }): Promise<{ statusCode: number; payload: Record<string, unknown> }> {
    const { ownerId, body, runGuarded } = args;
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
    const article = articleId ? await this.repository.findArticleById(articleId) : null;
    const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
    if (systemPrompt.trim()) messages.push({ role: "system", content: systemPrompt.trim() });
    if (includeArticleContext && article) {
      messages.push({ role: "system", content: `ARTICLE CONTEXT:\n${buildArticleContext(article)}` });
    }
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
      if (provider === "huggingface" && !resolvedModel.trim()) {
        throw new LocalLlmWorkspaceError(400, "Hugging Face model is required", "hf_model_missing");
      }
      if (provider === "huggingface" && !String(env.HUGGINGFACE_API_KEY || "").trim()) {
        throw new LocalLlmWorkspaceError(
          400,
          "HUGGINGFACE_API_KEY is missing. Set it in Config & Secrets or choose provider=local.",
          "hf_api_key_missing",
        );
      }
      const result = await runGuarded(() => llmGatewayService.runChat({
        provider,
        endpointUrl: resolvedEndpointUrl,
        model: resolvedModel,
        messages,
        temperature,
        maxTokens,
        timeoutMs: env.LOCAL_LLM_TIMEOUT_SECONDS * 1_000,
        ...(provider === "huggingface"
          ? { topP: env.HUGGINGFACE_TOP_P, topK: env.HUGGINGFACE_TOP_K, minP: env.HUGGINGFACE_MIN_P }
          : {}),
      })).catch((error: unknown) => {
        const message = String(error instanceof Error ? error.message : error);
        if (provider === "local" && /econnrefused|connect\s+refused|connection\s+refused/i.test(message)) {
          throw new LocalLlmWorkspaceError(
            503,
            `Local model endpoint is unreachable at ${resolvedEndpointUrl || "LOCAL_LLM_BASE_URL"}.`,
            "local_llm_unreachable",
          );
        }
        throw error;
      });
      const durationMs = result.durationMs ?? Date.now() - startedAt;
      const run = store
        ? await this.repository.createPromptRun({
          ownerId,
          articleId: article ? article._id : null,
          articleSnapshot: articleSnapshot(article),
          label,
          status: "success",
          errorMessage: null,
          endpointUrl: String(result.endpointUrl || resolvedEndpointUrl),
          model: String(result.model || resolvedModel),
          systemPrompt: systemPrompt.trim() || null,
          userPrompt,
          includeArticleContext,
          temperature: Number.isFinite(temperature) ? temperature : null,
          maxTokens: Number.isFinite(maxTokens) ? Math.floor(maxTokens!) : null,
          request: redactHttpResponseEvidence(result.request),
          response: redactHttpResponseEvidence({ response: result.response, policyAudit: result.policyAudit ?? null }),
          responseText: result.content,
          durationMs,
        })
        : null;
      return {
        statusCode: 200,
        payload: {
          run: run ? { id: run.id, createdAt: run.createdAt } : null,
          provider,
          model: result.model,
          output: { content: result.content, reasoning: result.reasoning },
          policyAudit: result.policyAudit ?? null,
          durationMs,
          article: articleSnapshot(article),
        },
      };
    } catch (error) {
      const normalized = normalizeError(error);
      const durationMs = Date.now() - startedAt;
      const run = store
        ? await this.repository.createPromptRun({
          ownerId,
          articleId: article ? article._id : null,
          articleSnapshot: articleSnapshot(article),
          label,
          status: "error",
          errorMessage: String(redactHttpResponseEvidence(normalized.message)),
          endpointUrl: resolvedEndpointUrl,
          model: resolvedModel,
          systemPrompt: systemPrompt.trim() || null,
          userPrompt,
          includeArticleContext,
          temperature: Number.isFinite(temperature) ? temperature : null,
          maxTokens: Number.isFinite(maxTokens) ? Math.floor(maxTokens!) : null,
          request: redactHttpResponseEvidence({ provider, messages }),
          response: null,
          responseText: null,
          durationMs,
        })
        : null;
      return {
        statusCode: normalized.statusCode || 500,
        payload: {
          detail: String(redactHttpResponseEvidence(normalized.message)),
          ...(normalized.code ? { code: normalized.code } : {}),
          run: run ? { id: run.id, createdAt: run.createdAt } : null,
          durationMs,
        },
      };
    }
  }

  async listPromptRunsPage(input: {
    ownerId: string;
    limit?: unknown;
    offset?: unknown;
    sortBy?: unknown;
    sortDir?: unknown;
    articleId?: unknown;
    status?: unknown;
  }) {
    const limit = Math.max(1, Math.min(Number(input.limit ?? 50), 200));
    const offset = Math.max(0, Number(input.offset ?? 0));
    const sortBy = parseSortBy(input.sortBy, new Set(["createdAt", "durationMs", "id"]), "createdAt");
    const sortDir = parseSortDir(input.sortDir);
    const { rows, total } = await this.repository.listPromptRunsPage({
      ownerId: input.ownerId,
      articleId: input.articleId ? String(input.articleId) : undefined,
      status: input.status ? String(input.status) : undefined,
      limit,
      offset,
      sortBy,
      sortDir,
    });
    return {
      items: rows.map((row) => ({
        ...withoutPersistenceOwner(row),
        responsePreview: truncateText(row.responseText || "", 220),
        article: row.articleSnapshot,
      })),
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
    };
  }

  async getPromptRunById(runId: string, ownerId: string) {
    const row = await this.repository.findPromptRunById(runId, ownerId);
    if (!row) return null;
    return {
      run: {
        ...withoutPersistenceOwner(row),
        request: redactHttpResponseEvidence(row.request),
        response: redactHttpResponseEvidence(row.response),
      },
      article: row.articleSnapshot,
    };
  }

  async createChatSession(ownerId: string, body: Record<string, unknown>) {
    assertNoInlineCredential(body);
    const articleId = body.articleId != null && body.articleId !== "" ? String(body.articleId) : null;
    const includeArticleContext = body.includeArticleContext == null ? true : Boolean(body.includeArticleContext);
    const provider = parseProvider(body.provider);
    const systemPrompt = boundedText(body.systemPrompt, "systemPrompt", LOCAL_LLM_MAX_SYSTEM_PROMPT_CHARACTERS);
    assertNoSecretsInJson({ systemPrompt }, "Local LLM session");
    const article = articleId ? await this.repository.findArticleById(articleId) : null;
    const localRuntime = provider === "local" ? resolveLocalRuntime(body.endpointUrl, body.model) : null;
    const endpointUrl = provider === "huggingface"
      ? firstNonEmpty(body.endpointUrl, env.HUGGINGFACE_ENDPOINT_URL, "https://router.huggingface.co/v1")
      : localRuntime!.endpointUrl;
    const model = provider === "huggingface"
      ? resolveHuggingFaceModel(body.model)
      : localRuntime!.model;
    if (!model) {
      throw new LocalLlmWorkspaceError(400, "Hugging Face model is required", "hf_model_missing");
    }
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
    const session = await this.repository.createChatSession({
      ownerId,
      title,
      articleId: article ? article._id : null,
      provider,
      articleSnapshot: articleSnapshot(article),
      endpointUrl,
      model,
      systemPrompt: systemPrompt.trim() || null,
      articleContext: includeArticleContext && article ? buildArticleContext(article) : null,
      messages: [],
    });
    return { session: withoutPersistenceOwner(session) };
  }

  async listChatSessionsPage(input: {
    ownerId: string;
    limit?: unknown;
    offset?: unknown;
    sortBy?: unknown;
    sortDir?: unknown;
    articleId?: unknown;
  }) {
    const limit = Math.max(1, Math.min(Number(input.limit ?? 50), 200));
    const offset = Math.max(0, Number(input.offset ?? 0));
    const sortBy = parseSortBy(input.sortBy, new Set(["updatedAt", "createdAt", "id"]), "updatedAt");
    const sortDir = parseSortDir(input.sortDir);
    const { rows, total, messageCounts } = await this.repository.listChatSessionsPage({
      ownerId: input.ownerId,
      articleId: input.articleId ? String(input.articleId) : undefined,
      limit,
      offset,
      sortBy,
      sortDir,
    });
    return {
      items: rows.map((row) => ({
        ...withoutPersistenceOwner(row),
        messageCount: messageCounts.get(row.id) ?? 0,
        article: row.articleSnapshot,
      })),
      total,
      limit,
      offset,
      sortBy,
      sortDir,
      hasMore: offset + rows.length < total,
    };
  }

  async getChatSessionById(sessionId: string, ownerId: string) {
    const session = await this.repository.findChatSessionById(sessionId, ownerId);
    if (!session) return null;
    return {
      session: {
        ...withoutPersistenceOwner(session),
        messages: undefined,
        articleContext: session.articleContext ? truncateText(session.articleContext, 12_000) : null,
      },
      messages: (session.messages || []).map((message: any) => ({
        ...message,
        request: redactHttpResponseEvidence(message.request),
        response: redactHttpResponseEvidence(message.response),
      })),
      article: session.articleSnapshot,
    };
  }

  async postChatMessage(args: {
    sessionId: string;
    ownerId: string;
    body: Record<string, unknown>;
    runGuarded: <T>(operation: () => Promise<T>) => Promise<T>;
  }) {
    const { sessionId, ownerId, body, runGuarded } = args;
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

    return runGuarded(async () => {
      const userMessage = { role: "user", content, createdAt: new Date() };
      const session = await this.repository.appendChatMessage(
        sessionId,
        ownerId,
        userMessage,
        LOCAL_LLM_MAX_STORED_MESSAGES,
      );
      if (!session) return null;

      const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
      if (session.systemPrompt) messages.push({ role: "system", content: session.systemPrompt });
      if (session.articleContext) {
        messages.push({ role: "system", content: `ARTICLE CONTEXT:\n${truncateText(session.articleContext, 12_000)}` });
      }
      messages.push(...boundedConversationHistory(session.messages));
      const provider = resolvePersistedProvider(session);
      const model = provider === "huggingface"
        ? resolveHuggingFaceModel(session.model)
        : assertConfiguredModel(session.model, [env.LOCAL_LLM_MODEL, env.OLLAMA_MODEL], "local");
      const completion = await llmGatewayService.runChat({
        provider,
        endpointUrl: session.endpointUrl || undefined,
        model,
        messages,
        temperature,
        maxTokens,
        timeoutMs: env.LOCAL_LLM_TIMEOUT_SECONDS * 1_000,
        ...(provider === "huggingface"
          ? { topP: env.HUGGINGFACE_TOP_P, topK: env.HUGGINGFACE_TOP_K, minP: env.HUGGINGFACE_MIN_P }
          : {}),
      });
      const assistant = {
        role: "assistant",
        content: completion.content,
        request: redactHttpResponseEvidence(completion.request),
        response: redactHttpResponseEvidence({ response: completion.response, policyAudit: completion.policyAudit ?? null }),
        durationMs: completion.durationMs,
        createdAt: new Date(),
      };
      const updated = await this.repository.appendChatMessage(
        sessionId,
        ownerId,
        assistant,
        LOCAL_LLM_MAX_STORED_MESSAGES,
      );
      if (!updated) return null;
      const savedAssistant = (updated.messages || [])[updated.messages.length - 1];
      return {
        assistant: { ...savedAssistant, request: undefined, response: undefined },
        output: { content: completion.content, reasoning: completion.reasoning },
        policyAudit: completion.policyAudit ?? null,
        durationMs: completion.durationMs,
      };
    });
  }
}
