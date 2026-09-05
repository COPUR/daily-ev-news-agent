import axios from "axios";
import { env } from "../config/env.js";
import { LLM_GATEWAY_MAX_OUTPUT_TOKENS, LLM_GATEWAY_MAX_TIMEOUT_MS } from "./llmGateway/limits.js";
import {
  assertPolicyAllowed,
  buildPromptPolicyAudit,
  buildResponsePolicyAudit,
  createLlmPolicyAuditSnapshot,
  type LlmPolicyAuditSnapshot,
} from "./llmGateway/policy.js";
import {
  authorizeLlmEndpoint,
  llmAxiosRequestConfig,
} from "./llmGateway/endpointPolicy.js";

export type LocalLlmChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

function normalizeBaseUrl(value: string): string {
  return String(value || "").trim().replace(/\/+$/, "");
}

type LocalLlmEndpoint = {
  kind: "openai" | "ollama";
  url: string;
};

function isConventionalOllamaBaseUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.port === "11434" && (!parsed.pathname || parsed.pathname === "/");
  } catch {
    return false;
  }
}

function resolveChatCompletionEndpoints(baseUrl: string): LocalLlmEndpoint[] {
  const clean = normalizeBaseUrl(baseUrl);
  if (!clean) {
    throw new Error("LOCAL_LLM_BASE_URL is not configured");
  }
  const lower = clean.toLowerCase();
  if (lower.includes("/v1/chat/completions")) {
    return [{ kind: "openai", url: clean }];
  }
  if (lower.includes("/api/chat") || lower.includes("/api/generate")) {
    return [{ kind: "ollama", url: clean }];
  }

  const endpoints: LocalLlmEndpoint[] = [];
  if (clean.endsWith("/v1")) {
    endpoints.push({ kind: "openai", url: `${clean}/chat/completions` });
  } else if (lower.includes("/v1/")) {
    endpoints.push({ kind: "openai", url: clean });
  } else {
    const openAi = { kind: "openai", url: `${clean}/v1/chat/completions` } as const;
    const ollama = { kind: "ollama", url: `${clean}/api/chat` } as const;

    // Ollama's native endpoint supports `think: false`; its OpenAI-compatible
    // endpoint may leave reasoning enabled for Qwen and exhaust the timeout.
    if (isConventionalOllamaBaseUrl(clean)) {
      endpoints.push(ollama, openAi);
    } else {
      endpoints.push(openAi, ollama);
    }
  }

  // Explicit OpenAI-compatible bases still retain native Ollama as a fallback.
  if (!lower.includes("/v1/") && !endpoints.some((endpoint) => endpoint.kind === "ollama")) {
    endpoints.push({ kind: "ollama", url: `${clean}/api/chat` });
  }

  return endpoints;
}

function normalizeError(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const message = record.message ?? record.error ?? record.detail;
    if (typeof message === "string" && message.trim()) return message.trim();
    return JSON.stringify(record);
  }
  return String(value ?? "");
}

function extractOpenAiChatCompletion(data: unknown): { content: string | null; reasoning: string | null } {
  if (!data || typeof data !== "object") {
    return { content: null, reasoning: null };
  }
  const record = data as Record<string, unknown>;
  const choices = record.choices;
  if (!Array.isArray(choices) || !choices.length) {
    return { content: null, reasoning: null };
  }
  const first = choices[0];
  if (!first || typeof first !== "object") {
    return { content: null, reasoning: null };
  }
  const message = (first as Record<string, unknown>).message as Record<string, unknown> | undefined;
  if (!message || typeof message !== "object") {
    return { content: null, reasoning: null };
  }

  const content = typeof message.content === "string" ? message.content : null;
  // llama.cpp (and some OpenAI-compatible servers) may include reasoning_content for "thinking" models.
  const reasoning =
    typeof (message as any).reasoning_content === "string"
      ? String((message as any).reasoning_content)
      : null;
  return { content, reasoning };
}

function extractOllamaChatCompletion(data: unknown): { content: string | null; reasoning: string | null } {
  if (!data || typeof data !== "object") {
    return { content: null, reasoning: null };
  }
  const record = data as Record<string, unknown>;
  const message = record.message as Record<string, unknown> | undefined;
  const messageContent = typeof message?.content === "string" ? message.content : null;
  const responseContent = typeof record.response === "string" ? record.response : null;
  const reasoning =
    typeof message?.reasoning === "string"
      ? message.reasoning
      : typeof (record as any).thinking === "string"
        ? String((record as any).thinking)
        : null;
  return {
    content: messageContent || responseContent,
    reasoning,
  };
}

export async function localChatCompletion(args: {
  endpointUrl?: string;
  apiKey?: string;
  model?: string;
  messages: LocalLlmChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  jsonSchema?: Record<string, unknown>;
}): Promise<{
  endpointUrl: string;
  model: string;
  durationMs: number;
  request: unknown;
  response: unknown;
  content: string;
  reasoning: string | null;
  policyAudit: LlmPolicyAuditSnapshot;
}> {
  const requestedEndpointUrl = normalizeBaseUrl(args.endpointUrl || env.LOCAL_LLM_BASE_URL);
  if (!requestedEndpointUrl) {
    throw new Error("LOCAL_LLM_BASE_URL is not configured");
  }
  const endpointAccess = await authorizeLlmEndpoint({
    kind: "local",
    endpointUrl: requestedEndpointUrl,
    configuredEndpointUrls: [env.LOCAL_LLM_BASE_URL, env.OLLAMA_BASE_URL],
    allowConfiguredPrivateNetwork: true,
  });
  const endpointUrl = normalizeBaseUrl(endpointAccess.endpointUrl);
  const requestedModel = String(args.model || "").trim();
  const configuredModel = String(env.LOCAL_LLM_MODEL || "").trim();
  const model = requestedModel
    || (configuredModel && configuredModel !== "local-model" ? configuredModel : String(env.OLLAMA_MODEL || "local-model"));
  const temperature = typeof args.temperature === "number" ? args.temperature : 0.6;
  const maxTokens = typeof args.maxTokens === "number" ? args.maxTokens : LLM_GATEWAY_MAX_OUTPUT_TOKENS;
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > LLM_GATEWAY_MAX_OUTPUT_TOKENS) {
    throw new Error(`maxTokens must be an integer between 1 and ${LLM_GATEWAY_MAX_OUTPUT_TOKENS}`);
  }
  const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : env.LOCAL_LLM_TIMEOUT_SECONDS * 1000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > LLM_GATEWAY_MAX_TIMEOUT_MS) {
    throw new Error(`timeoutMs must be an integer between 1000 and ${LLM_GATEWAY_MAX_TIMEOUT_MS}`);
  }
  const callerApiKey = String(args.apiKey || "").trim();
  const apiKey = callerApiKey || (
    endpointAccess.mayUseServerCredential
      ? String(env.LOCAL_LLM_API_KEY || "").trim()
      : ""
  );
  const endpoints = resolveChatCompletionEndpoints(endpointUrl);
  const promptText = args.messages
    .map((item) => `${String(item.role || "").toUpperCase()}: ${String(item.content || "")}`)
    .join("\n\n")
    .trim();
  const promptAudit = buildPromptPolicyAudit({ text: promptText });
  assertPolicyAllowed(promptAudit);

  const startedAt = Date.now();
  let lastError: unknown = null;
  for (const target of endpoints) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const requestBody =
      target.kind === "openai"
        ? {
          model,
          messages: args.messages,
          temperature,
          max_tokens: maxTokens,
          stream: false,
          ...(args.jsonSchema
            ? {
                response_format: {
                  type: "json_schema",
                  json_schema: { name: "structured_output", strict: true, schema: args.jsonSchema },
                },
              }
            : {}),
        }
        : {
          model,
          messages: args.messages,
          stream: false,
          think: false,
          ...(args.jsonSchema ? { format: args.jsonSchema } : {}),
          options: {
            temperature,
            num_predict: Math.max(1, Math.floor(maxTokens)),
          },
        };

    try {
      const response = await axios.post(
        target.url,
        requestBody,
        llmAxiosRequestConfig({ access: endpointAccess, timeoutMs, headers }),
      );
      const { content, reasoning } =
        target.kind === "openai" ? extractOpenAiChatCompletion(response.data) : extractOllamaChatCompletion(response.data);
      const trimmed = (content || "").trim();
      const trimmedReasoning = (reasoning || "").trim();
      const finalContent = trimmed || trimmedReasoning;
      if (!finalContent) {
        throw new Error("empty chat completion response");
      }
      const responseAudit = buildResponsePolicyAudit({ text: finalContent });
      assertPolicyAllowed(responseAudit);
      const requestSnapshot = {
        url: target.url,
        headers: apiKey ? { Authorization: "[REDACTED]" } : {},
        body: requestBody,
      };
      const policyAudit = createLlmPolicyAuditSnapshot({
        useCase: "local_llm.chat_completion",
        provider: target.kind,
        model,
        endpointUrl: target.url,
        startedAtMs: startedAt,
        prompt: promptAudit,
        response: responseAudit,
        requestPayload: requestSnapshot,
        responsePayload: response.data,
        metadata: {
          endpointBase: endpointUrl,
          endpointKind: target.kind,
          endpointCandidates: endpoints.length,
          endpointTrust: endpointAccess.trust,
          credentialSource: callerApiKey ? "caller" : apiKey ? "server" : "none",
        },
      });

      return {
        endpointUrl,
        model,
        durationMs: Date.now() - startedAt,
        request: requestSnapshot,
        response: response.data,
        content: finalContent,
        reasoning: trimmedReasoning || null,
        policyAudit,
      };
    } catch (error) {
      lastError = error;
    }
  }

  if (axios.isAxiosError(lastError)) {
    const detail = normalizeError(lastError.response?.data || lastError.message);
    throw new Error(detail || "unknown local LLM error");
  }
  throw lastError instanceof Error ? lastError : new Error("unknown local LLM error");
}
