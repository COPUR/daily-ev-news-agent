import axios from "axios";
import OpenAI from "openai";
import { env } from "../../config/env.js";
import { runHuggingFacePrompt } from "../huggingface.js";
import { localChatCompletion } from "../localLlm.js";
import type { LlmProviderStrategyPort } from "./ports.js";
import type { LlmGatewayChatRequest, LlmGatewayMessage, LlmGatewayPromptRequest, LlmGatewayProvider, LlmGatewayResponse } from "./types.js";
import {
  assertPolicyAllowed,
  buildPromptPolicyAudit,
  buildResponsePolicyAudit,
  createLlmPolicyAuditSnapshot,
  type LlmPolicyAuditSnapshot,
} from "./policy.js";
import {
  authorizeHostedSdkEndpoint,
  authorizeLlmEndpoint,
  llmAxiosRequestConfig,
} from "./endpointPolicy.js";
import { LLM_GATEWAY_MAX_OUTPUT_TOKENS, LLM_GATEWAY_MAX_TIMEOUT_MS } from "./limits.js";

function asNonEmptyString(value: unknown): string | null {
  const normalized = String(value ?? "").trim();
  return normalized || null;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return value;
}

function openAiContent(data: unknown): string {
  const choices = (data as any)?.choices;
  const content = choices?.[0]?.message?.content;
  if (typeof content === "string" && content.trim()) return content;
  return "";
}

function openAiReasoning(data: unknown): string | null {
  const raw = (data as any)?.choices?.[0]?.message?.reasoning_content;
  return typeof raw === "string" && raw.trim() ? raw : null;
}

function ollamaContent(data: unknown): string {
  const messageContent = (data as any)?.message?.content;
  if (typeof messageContent === "string" && messageContent.trim()) return messageContent;
  const response = (data as any)?.response;
  if (typeof response === "string" && response.trim()) return response;
  return "";
}

function ollamaReasoning(data: unknown): string | null {
  const raw = (data as any)?.message?.reasoning ?? (data as any)?.thinking;
  return typeof raw === "string" && raw.trim() ? raw : null;
}

export function buildSingleTurnPrompt(messages: LlmGatewayMessage[]): string {
  return messages
    .map((message) => {
      const content = typeof message.content === "string"
        ? message.content
        : message.content
          .map((part) => part.type === "text" ? part.text : `[validated image: ${part.image_url.url}]`)
          .join("\n");
      return `${String(message.role || "").toUpperCase()}:\n${content}`;
    })
    .join("\n\n")
    .trim();
}

function textOnlyMessages(messages: LlmGatewayMessage[]): Array<{ role: "system" | "user" | "assistant"; content: string }> {
  return messages.map((message) => ({
    role: message.role,
    content: typeof message.content === "string"
      ? message.content
      : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n"),
  }));
}

function resolveModel(provider: LlmGatewayProvider, args: { model?: string }): string {
  const requested = asNonEmptyString(args.model);
  if (requested) return requested;
  if (provider === "openai") return String(env.OPENAI_MODEL || "gpt-4o-mini");
  if (provider === "anthropic") return String(env.ANTHROPIC_MODEL || "claude-sonnet-5");
  if (provider === "xai") return String(env.XAI_MODEL || "grok-2-latest");
  if (provider === "ollama") return String(env.OLLAMA_MODEL || "llama3.1:8b");
  if (provider === "huggingface") return String(env.HUGGINGFACE_MODEL_ID || "");
  return String(env.LOCAL_LLM_MODEL || "");
}

function createAnthropicStrategy(): LlmProviderStrategyPort {
  return {
    provider: "anthropic",
    async runPrompt(args: LlmGatewayPromptRequest): Promise<LlmGatewayResponse> {
      return this.runChat({
        provider: "anthropic",
        messages: [{ role: "user", content: String(args.prompt || "") }],
        endpointUrl: args.endpointUrl,
        apiKey: args.apiKey,
        model: args.model,
        maxTokens: args.maxTokens,
        timeoutMs: args.timeoutMs,
        format: args.format,
        jsonSchema: args.jsonSchema,
      });
    },
    async runChat(args: LlmGatewayChatRequest): Promise<LlmGatewayResponse> {
      const startedAt = Date.now();
      const promptText = buildSingleTurnPrompt(args.messages);
      const promptAudit = buildPromptPolicyAudit({ text: promptText });
      assertPolicyAllowed(promptAudit);

      const endpointAccess = authorizeHostedSdkEndpoint({
        provider: "anthropic",
        requestedEndpointUrl: args.endpointUrl,
      });
      const apiKey = asNonEmptyString(args.apiKey) || asNonEmptyString(env.ANTHROPIC_API_KEY);
      if (!apiKey) throw new Error("ANTHROPIC_API_KEY is missing");
      const model = resolveModel("anthropic", args);
      const endpointUrl = endpointAccess.endpointUrl;
      const textMessages = textOnlyMessages(args.messages);
      const system = textMessages
        .filter((message) => message.role === "system")
        .map((message) => message.content)
        .join("\n\n")
        .trim();
      const messages = textMessages
        .filter((message) => message.role !== "system")
        .map((message) => ({ role: message.role as "user" | "assistant", content: message.content }));
      if (!messages.length) throw new Error("anthropic requires at least one user or assistant message");
      const maxTokens = Math.max(1, Math.floor(asNumber(args.maxTokens) ?? LLM_GATEWAY_MAX_OUTPUT_TOKENS));
      const { default: Anthropic } = await import("@anthropic-ai/sdk");
      const client = new Anthropic({
        apiKey,
        baseURL: endpointUrl,
        timeout: resolveTimeoutMs(args),
        maxRetries: 0,
      });
      const requestPayload = {
        provider: "anthropic" as const,
        endpointUrl,
        model,
        system: system || null,
        messages,
        maxTokens,
        format: args.format ?? "text",
      };
      const response = await client.messages.create({
        model,
        max_tokens: maxTokens,
        messages,
        ...(system ? { system } : {}),
      });
      const content = response.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n")
        .trim();
      if (!content) throw new Error("anthropic returned empty content");
      const responseAudit = buildResponsePolicyAudit({ text: content });
      assertPolicyAllowed(responseAudit);
      const policyAudit = createLlmPolicyAuditSnapshot({
        useCase: "llm_gateway.anthropic.chat",
        provider: "anthropic",
        model,
        endpointUrl,
        startedAtMs: startedAt,
        prompt: promptAudit,
        response: responseAudit,
        requestPayload,
        responsePayload: response,
      });
      return {
        provider: "anthropic",
        endpointUrl,
        model: String(response.model || model),
        durationMs: Date.now() - startedAt,
        request: requestPayload,
        response,
        content,
        reasoning: null,
        policyAudit,
      };
    },
  };
}

function resolveTimeoutMs(args: { timeoutMs?: number }): number {
  return Math.min(LLM_GATEWAY_MAX_TIMEOUT_MS, asNumber(args.timeoutMs) ?? (env.REQUEST_TIMEOUT_SECONDS * 1000));
}

function resolveLocalTimeoutMs(args: { timeoutMs?: number }): number {
  return Math.min(LLM_GATEWAY_MAX_TIMEOUT_MS, asNumber(args.timeoutMs) ?? (env.LOCAL_LLM_TIMEOUT_SECONDS * 1000));
}

function ollamaGenerationOptions(args: {
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  topK?: number;
  minP?: number;
}): Record<string, number> | null {
  const options: Record<string, number> = {};
  const temperature = asNumber(args.temperature);
  const maxTokens = asNumber(args.maxTokens);
  const topP = asNumber(args.topP);
  const topK = asNumber(args.topK);
  const minP = asNumber(args.minP);
  if (temperature !== undefined) options.temperature = Math.max(0, Math.min(2, temperature));
  if (maxTokens !== undefined && maxTokens > 0) {
    options.num_predict = Math.min(LLM_GATEWAY_MAX_OUTPUT_TOKENS, Math.floor(maxTokens));
  }
  if (topP !== undefined) options.top_p = Math.max(0, Math.min(1, topP));
  if (topK !== undefined && topK > 0) options.top_k = Math.min(1_000, Math.floor(topK));
  if (minP !== undefined) options.min_p = Math.max(0, Math.min(1, minP));
  return Object.keys(options).length ? options : null;
}

function createLocalStrategy(): LlmProviderStrategyPort {
  return {
    provider: "local",
    async runPrompt(args: LlmGatewayPromptRequest): Promise<LlmGatewayResponse> {
      const message: LlmGatewayMessage = { role: "user", content: String(args.prompt || "") };
      return this.runChat({
        provider: "local",
        messages: [message],
        endpointUrl: args.endpointUrl,
        apiKey: args.apiKey,
        model: args.model,
        temperature: args.temperature,
        maxTokens: args.maxTokens,
        timeoutMs: args.timeoutMs,
        format: args.format,
        jsonSchema: args.jsonSchema,
        thinking: args.thinking,
      });
    },
    async runChat(args: LlmGatewayChatRequest): Promise<LlmGatewayResponse> {
      const completion = await localChatCompletion({
        endpointUrl: args.endpointUrl,
        apiKey: args.apiKey,
        model: args.model,
        messages: textOnlyMessages(args.messages),
        temperature: args.temperature,
        maxTokens: args.maxTokens,
        timeoutMs: resolveLocalTimeoutMs(args),
        jsonSchema: args.jsonSchema,
      });
      return {
        provider: "local",
        endpointUrl: completion.endpointUrl || null,
        model: completion.model,
        durationMs: completion.durationMs,
        request: completion.request,
        response: completion.response,
        content: completion.content,
        reasoning: completion.reasoning,
        policyAudit: completion.policyAudit,
      };
    },
  };
}

function createHuggingFaceStrategy(): LlmProviderStrategyPort {
  return {
    provider: "huggingface",
    async runPrompt(args: LlmGatewayPromptRequest): Promise<LlmGatewayResponse> {
      const startedAt = Date.now();
      const model = resolveModel("huggingface", args);
      if (!model) {
        throw new Error("HUGGINGFACE_MODEL_ID is missing");
      }

      const endpointUrl = asNonEmptyString(args.endpointUrl) || asNonEmptyString(env.HUGGINGFACE_ENDPOINT_URL);
      const prompt = String(args.prompt || "");
      const temperature = asNumber(args.temperature) ?? env.HUGGINGFACE_TEMPERATURE;
      const maxTokens = asNumber(args.maxTokens) ?? LLM_GATEWAY_MAX_OUTPUT_TOKENS;
      let policyAudit: LlmPolicyAuditSnapshot | undefined;

      const content = await runHuggingFacePrompt({
        apiKey: args.apiKey,
        serverApiKey: env.HUGGINGFACE_API_KEY,
        configuredEndpointUrl: env.HUGGINGFACE_ENDPOINT_URL,
        modelId: model,
        endpointUrl: endpointUrl || undefined,
        prompt,
        timeoutMs: resolveTimeoutMs(args),
        temperature,
        topP: asNumber(args.topP) ?? env.HUGGINGFACE_TOP_P,
        topK: asNumber(args.topK) ?? env.HUGGINGFACE_TOP_K,
        minP: asNumber(args.minP) ?? env.HUGGINGFACE_MIN_P,
        maxTokens,
        useCase: "llm_gateway.huggingface.prompt",
        auditSink: (snapshot) => {
          policyAudit = snapshot;
        },
      });

      return {
        provider: "huggingface",
        endpointUrl: endpointUrl || "https://router.huggingface.co",
        model,
        durationMs: Date.now() - startedAt,
        request: {
          provider: "huggingface",
          endpointUrl: endpointUrl || null,
          model,
          prompt,
          temperature,
          maxTokens,
        },
        response: { content },
        content,
        reasoning: null,
        policyAudit,
      };
    },
    async runChat(args: LlmGatewayChatRequest): Promise<LlmGatewayResponse> {
      return this.runPrompt({
        provider: "huggingface",
        prompt: buildSingleTurnPrompt(args.messages),
        endpointUrl: args.endpointUrl,
        apiKey: args.apiKey,
        model: args.model,
        temperature: args.temperature,
        maxTokens: args.maxTokens,
        timeoutMs: args.timeoutMs,
        topP: args.topP,
        topK: args.topK,
        minP: args.minP,
      });
    },
  };
}

function createOpenAiLikeStrategy(provider: "openai" | "xai"): LlmProviderStrategyPort {
  return {
    provider,
    async runPrompt(args: LlmGatewayPromptRequest): Promise<LlmGatewayResponse> {
      const message: LlmGatewayMessage = { role: "user", content: String(args.prompt || "") };
      return this.runChat({
        provider,
        messages: [message],
        endpointUrl: args.endpointUrl,
        apiKey: args.apiKey,
        model: args.model,
        temperature: args.temperature,
        maxTokens: args.maxTokens,
        timeoutMs: args.timeoutMs,
        topP: args.topP,
        format: args.format,
        jsonSchema: args.jsonSchema,
      });
    },
    async runChat(args: LlmGatewayChatRequest): Promise<LlmGatewayResponse> {
      const startedAt = Date.now();
      const promptText = buildSingleTurnPrompt(args.messages);
      const promptAudit = buildPromptPolicyAudit({ text: promptText });
      assertPolicyAllowed(promptAudit);

      const model = resolveModel(provider, args);
      const endpointAccess = authorizeHostedSdkEndpoint({
        provider,
        requestedEndpointUrl: args.endpointUrl,
        configuredXaiBaseUrl: env.XAI_BASE_URL,
      });
      const apiKey = asNonEmptyString(args.apiKey) || (
        provider === "openai" ? asNonEmptyString(env.OPENAI_API_KEY) : asNonEmptyString(env.XAI_API_KEY)
      );
      if (!apiKey) {
        throw new Error(provider === "openai" ? "OPENAI_API_KEY is missing" : "XAI_API_KEY is missing");
      }
      const endpointUrl = endpointAccess.endpointUrl;

      const client = new OpenAI({
        apiKey,
        baseURL: endpointUrl,
        timeout: resolveTimeoutMs(args),
        maxRetries: 0,
      });

      const maxTokens = asNumber(args.maxTokens) ?? LLM_GATEWAY_MAX_OUTPUT_TOKENS;
      const response = await client.chat.completions.create({
        model,
        messages: args.messages as any,
        temperature: asNumber(args.temperature) ?? 0.2,
        max_tokens: Math.floor(maxTokens),
        ...(asNumber(args.topP) ? { top_p: asNumber(args.topP) } : {}),
        ...(provider === "openai" && args.jsonSchema
          ? {
              response_format: {
                type: "json_schema" as const,
                json_schema: { name: "structured_output", strict: true, schema: args.jsonSchema },
              },
            }
          : args.format === "json" ? { response_format: { type: "json_object" as const } } : {}),
      });

      const content = openAiContent(response);
      if (!content.trim()) {
        throw new Error(`${provider} returned empty content`);
      }
      const responseAudit = buildResponsePolicyAudit({ text: content });
      assertPolicyAllowed(responseAudit);

      const requestPayload = {
        provider,
        endpointUrl,
        model,
        messages: textOnlyMessages(args.messages),
        temperature: asNumber(args.temperature) ?? 0.2,
        maxTokens,
        topP: asNumber(args.topP) ?? null,
        jsonSchema: args.jsonSchema ?? null,
      };
      const policyAudit = createLlmPolicyAuditSnapshot({
        useCase: `llm_gateway.${provider}.chat`,
        provider,
        model,
        endpointUrl,
        startedAtMs: startedAt,
        prompt: promptAudit,
        response: responseAudit,
        requestPayload,
        responsePayload: response,
      });

      return {
        provider,
        endpointUrl,
        model,
        durationMs: Date.now() - startedAt,
        request: requestPayload,
        response,
        content,
        reasoning: openAiReasoning(response),
        policyAudit,
      };
    },
  };
}

function createOllamaStrategy(): LlmProviderStrategyPort {
  return {
    provider: "ollama",
    async runPrompt(args: LlmGatewayPromptRequest): Promise<LlmGatewayResponse> {
      const startedAt = Date.now();
      const promptText = String(args.prompt || "");
      const promptAudit = buildPromptPolicyAudit({ text: promptText });
      assertPolicyAllowed(promptAudit);
      const requestedEndpoint = asNonEmptyString(args.endpointUrl) || asNonEmptyString(env.OLLAMA_BASE_URL);
      if (!requestedEndpoint) {
        throw new Error("OLLAMA_BASE_URL is missing");
      }
      const endpointAccess = await authorizeLlmEndpoint({
        kind: "local",
        endpointUrl: requestedEndpoint,
        configuredEndpointUrls: [env.OLLAMA_BASE_URL, env.LOCAL_LLM_BASE_URL],
        allowConfiguredPrivateNetwork: true,
      });
      const endpoint = endpointAccess.endpointUrl.replace(/\/+$/, "");
      const model = resolveModel("ollama", args);
      const options = ollamaGenerationOptions(args);
      const requestBody = {
        model,
        prompt: promptText,
        stream: false,
        ...(args.jsonSchema ? { format: args.jsonSchema } : args.format === "json" ? { format: "json" } : {}),
        ...(typeof args.thinking === "boolean" ? { think: args.thinking } : {}),
        ...(options ? { options } : {}),
      };
      const response = await axios.post(
        `${endpoint.replace(/\/$/, "")}/api/generate`,
        requestBody,
        llmAxiosRequestConfig({ access: endpointAccess, timeoutMs: resolveTimeoutMs(args) }),
      );
      const content = ollamaContent(response.data);
      if (!content.trim()) {
        throw new Error("ollama returned empty content");
      }
      const responseAudit = buildResponsePolicyAudit({ text: content });
      assertPolicyAllowed(responseAudit);
      const policyAudit = createLlmPolicyAuditSnapshot({
        useCase: "llm_gateway.ollama.prompt",
        provider: "ollama",
        model,
        endpointUrl: endpoint,
        startedAtMs: startedAt,
        prompt: promptAudit,
        response: responseAudit,
        requestPayload: requestBody,
        responsePayload: response.data,
      });
      return {
        provider: "ollama",
        endpointUrl: endpoint,
        model,
        durationMs: Date.now() - startedAt,
        request: {
          provider: "ollama",
          endpointUrl: endpoint,
          body: requestBody,
        },
        response: response.data,
        content,
        reasoning: ollamaReasoning(response.data),
        policyAudit,
      };
    },
    async runChat(args: LlmGatewayChatRequest): Promise<LlmGatewayResponse> {
      const startedAt = Date.now();
      const promptText = buildSingleTurnPrompt(args.messages);
      const promptAudit = buildPromptPolicyAudit({ text: promptText });
      assertPolicyAllowed(promptAudit);
      const requestedEndpoint = asNonEmptyString(args.endpointUrl) || asNonEmptyString(env.OLLAMA_BASE_URL);
      if (!requestedEndpoint) {
        throw new Error("OLLAMA_BASE_URL is missing");
      }
      const endpointAccess = await authorizeLlmEndpoint({
        kind: "local",
        endpointUrl: requestedEndpoint,
        configuredEndpointUrls: [env.OLLAMA_BASE_URL, env.LOCAL_LLM_BASE_URL],
        allowConfiguredPrivateNetwork: true,
      });
      const endpoint = endpointAccess.endpointUrl.replace(/\/+$/, "");
      const model = resolveModel("ollama", args);
      const options = ollamaGenerationOptions(args);
      const requestBody = {
        model,
        messages: textOnlyMessages(args.messages),
        stream: false,
        ...(args.jsonSchema ? { format: args.jsonSchema } : args.format === "json" ? { format: "json" } : {}),
        ...(typeof args.thinking === "boolean" ? { think: args.thinking } : {}),
        ...(options ? { options } : {}),
      };
      const response = await axios.post(
        `${endpoint.replace(/\/$/, "")}/api/chat`,
        requestBody,
        llmAxiosRequestConfig({ access: endpointAccess, timeoutMs: resolveTimeoutMs(args) }),
      );
      const content = ollamaContent(response.data);
      if (!content.trim()) {
        throw new Error("ollama returned empty content");
      }
      const responseAudit = buildResponsePolicyAudit({ text: content });
      assertPolicyAllowed(responseAudit);
      const policyAudit = createLlmPolicyAuditSnapshot({
        useCase: "llm_gateway.ollama.chat",
        provider: "ollama",
        model,
        endpointUrl: endpoint,
        startedAtMs: startedAt,
        prompt: promptAudit,
        response: responseAudit,
        requestPayload: requestBody,
        responsePayload: response.data,
      });
      return {
        provider: "ollama",
        endpointUrl: endpoint,
        model,
        durationMs: Date.now() - startedAt,
        request: {
          provider: "ollama",
          endpointUrl: endpoint,
          body: requestBody,
        },
        response: response.data,
        content,
        reasoning: ollamaReasoning(response.data),
        policyAudit,
      };
    },
  };
}

export function createDefaultLlmProviderStrategies(): LlmProviderStrategyPort[] {
  return [
    createLocalStrategy(),
    createHuggingFaceStrategy(),
    createOpenAiLikeStrategy("openai"),
    createAnthropicStrategy(),
    createOpenAiLikeStrategy("xai"),
    createOllamaStrategy(),
  ];
}
