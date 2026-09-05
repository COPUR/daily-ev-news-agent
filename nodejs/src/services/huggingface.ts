import axios from "axios";
import {
  LlmPolicyViolationError,
  assertPolicyAllowed,
  buildPromptPolicyAudit,
  buildResponsePolicyAudit,
  createLlmPolicyAuditSnapshot,
  type LlmPolicyAuditSnapshot,
} from "./llmGateway/policy.js";
import {
  authorizeLlmEndpoint,
  llmAxiosRequestConfig,
  type LlmEndpointAccess,
} from "./llmGateway/endpointPolicy.js";
import { LLM_GATEWAY_MAX_OUTPUT_TOKENS } from "./llmGateway/limits.js";

type InferenceProviderMap = Record<string, { status?: string }>;

function modelInfoEndpoint(modelId: string): string {
  return `https://huggingface.co/api/models/${modelId}?expand=inferenceProviderMapping`;
}

function inferenceFallbackEndpoint(modelId: string): string {
  return `https://router.huggingface.co/hf-inference/models/${modelId}`;
}

function providerChatEndpoint(provider: string): string {
  return `https://router.huggingface.co/${encodeURIComponent(provider)}/v1/chat/completions`;
}

function normalizeError(value: unknown): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const message = record.message ?? record.error ?? record.detail;
    if (typeof message === "string" && message.trim()) {
      return message.trim();
    }
    return JSON.stringify(record);
  }
  return String(value ?? "");
}

export function extractHuggingFaceGeneratedText(data: unknown): string {
  if (typeof data === "string") {
    return data;
  }

  if (Array.isArray(data)) {
    const first = data[0];
    if (typeof first === "string") {
      return first;
    }
    if (first && typeof first === "object" && "generated_text" in first) {
      const generated = (first as { generated_text?: unknown }).generated_text;
      if (typeof generated === "string") {
        return generated;
      }
    }
  }

  if (data && typeof data === "object" && "generated_text" in (data as Record<string, unknown>)) {
    const generated = (data as { generated_text?: unknown }).generated_text;
    if (typeof generated === "string") {
      return generated;
    }
  }

  if (data && typeof data === "object" && "error" in (data as Record<string, unknown>)) {
    throw new Error(normalizeError((data as { error?: unknown }).error));
  }

  return String(data ?? "");
}

function extractChatCompletionContent(data: unknown): string | null {
  if (!data || typeof data !== "object") {
    return null;
  }
  const record = data as Record<string, unknown>;
  const choices = record.choices;
  if (!Array.isArray(choices) || !choices.length) {
    return null;
  }

  const first = choices[0];
  if (!first || typeof first !== "object") {
    return null;
  }
  const message = (first as Record<string, unknown>).message;
  if (!message || typeof message !== "object") {
    return null;
  }
  const content = (message as Record<string, unknown>).content;
  if (typeof content === "string") {
    return content;
  }
  return null;
}

async function resolveProviderForModel(modelId: string, timeoutMs: number): Promise<string | null> {
  try {
    const access = await authorizeLlmEndpoint({
      kind: "huggingface",
      endpointUrl: "https://huggingface.co",
    });
    const response = await axios.get(
      modelInfoEndpoint(modelId),
      llmAxiosRequestConfig({ access, timeoutMs }),
    );
    const mapping = (response.data?.inferenceProviderMapping || {}) as InferenceProviderMap;
    const providers = Object.entries(mapping)
      .filter(([, info]) => String(info?.status || "").toLowerCase() === "live")
      .map(([provider]) => provider);
    return providers[0] || null;
  } catch {
    return null;
  }
}

export async function runHuggingFacePrompt(args: {
  apiKey?: string;
  serverApiKey?: string;
  configuredEndpointUrl?: string;
  modelId: string;
  prompt: string;
  timeoutMs: number;
  endpointUrl?: string;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  maxTokens?: number;
  useCase?: string;
  auditSink?: (snapshot: LlmPolicyAuditSnapshot) => void;
}): Promise<string> {
  const startedAt = Date.now();
  const promptAudit = buildPromptPolicyAudit({ text: args.prompt });
  assertPolicyAllowed(promptAudit);

  const emitAudit = (context: {
    provider: string;
    endpointUrl: string;
    requestPayload: unknown;
    responsePayload: unknown;
    outputText: string;
  }): string => {
    const responseAudit = buildResponsePolicyAudit({ text: context.outputText });
    assertPolicyAllowed(responseAudit);
    if (args.auditSink) {
      args.auditSink(createLlmPolicyAuditSnapshot({
        useCase: String(args.useCase || "huggingface.prompt"),
        provider: context.provider,
        model: args.modelId,
        endpointUrl: context.endpointUrl,
        startedAtMs: startedAt,
        prompt: promptAudit,
        response: responseAudit,
        requestPayload: context.requestPayload,
        responsePayload: context.responsePayload,
        metadata: {
          endpointTrust: endpointAccess.trust,
          credentialSource: callerApiKey ? "caller" : apiKey ? "server" : "none",
        },
      }));
    }
    return context.outputText;
  };

  const cleanEndpointUrl = typeof args.endpointUrl === "string" ? args.endpointUrl.trim() : "";
  const endpointAccess = await authorizeLlmEndpoint({
    kind: "huggingface",
    endpointUrl: cleanEndpointUrl || "https://router.huggingface.co",
    configuredEndpointUrls: args.configuredEndpointUrl ? [args.configuredEndpointUrl] : [],
  });
  const callerApiKey = String(args.apiKey || "").trim();
  const apiKey = callerApiKey || (
    endpointAccess.mayUseServerCredential
      ? String(args.serverApiKey || "").trim()
      : ""
  );
  if (!apiKey && !cleanEndpointUrl) {
    throw new Error("HUGGINGFACE_API_KEY is missing");
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const temperature = typeof args.temperature === "number" ? args.temperature : 0.2;
  const topP = typeof args.topP === "number" ? args.topP : undefined;
  const topK = typeof args.topK === "number" ? args.topK : undefined;
  const minP = typeof args.minP === "number" ? args.minP : undefined;
  const maxTokens = typeof args.maxTokens === "number" ? args.maxTokens : LLM_GATEWAY_MAX_OUTPUT_TOKENS;
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > LLM_GATEWAY_MAX_OUTPUT_TOKENS) {
    throw new Error(`maxTokens must be an integer between 1 and ${LLM_GATEWAY_MAX_OUTPUT_TOKENS}`);
  }

  const baseEndpointUrl = cleanEndpointUrl
    ? endpointAccess.endpointUrl.replace(/\/+$/, "")
    : "";
  const endpointCandidates: Array<{ kind: "chat" | "text"; url: string }> = [];

  if (baseEndpointUrl) {
    const chatUrl = baseEndpointUrl.includes("/v1/chat/completions")
      ? baseEndpointUrl
      : baseEndpointUrl.endsWith("/v1")
        ? `${baseEndpointUrl}/chat/completions`
        : `${baseEndpointUrl}/v1/chat/completions`;

    endpointCandidates.push({ kind: "chat", url: chatUrl });
    // Some endpoints accept {inputs,...} at the base URL (or a custom route). Try the given URL as-is.
    endpointCandidates.push({ kind: "text", url: baseEndpointUrl });

    const endpointCall = async (candidate: { kind: "chat" | "text"; url: string }) => {
      if (candidate.kind === "chat") {
        const requestPayload = {
          model: args.modelId,
          messages: [{ role: "user", content: args.prompt }],
          temperature,
          max_tokens: maxTokens,
          ...(typeof topP === "number" ? { top_p: topP } : {}),
          ...(typeof topK === "number" ? { top_k: topK } : {}),
          ...(typeof minP === "number" ? { min_p: minP } : {}),
        };
        const response = await axios.post(
          candidate.url,
          requestPayload,
          llmAxiosRequestConfig({ access: endpointAccess, timeoutMs: args.timeoutMs, headers }),
        );
        const content = extractChatCompletionContent(response.data);
        if (content && content.trim()) {
          return emitAudit({
            provider: "huggingface_chat_endpoint",
            endpointUrl: candidate.url,
            requestPayload,
            responsePayload: response.data,
            outputText: content,
          });
        }
        throw new Error("empty chat completion response");
      }

      const requestPayload = {
        inputs: args.prompt,
        parameters: {
          temperature,
          ...(typeof topP === "number" ? { top_p: topP } : {}),
          ...(typeof topK === "number" ? { top_k: topK } : {}),
          ...(typeof minP === "number" ? { min_p: minP } : {}),
          do_sample: true,
          max_new_tokens: maxTokens,
          return_full_text: false,
        },
        options: {
          wait_for_model: true,
        },
      };
      const response = await axios.post(
        candidate.url,
        requestPayload,
        llmAxiosRequestConfig({ access: endpointAccess, timeoutMs: args.timeoutMs, headers }),
      );
      const outputText = extractHuggingFaceGeneratedText(response.data);
      return emitAudit({
        provider: "huggingface_text_endpoint",
        endpointUrl: candidate.url,
        requestPayload,
        responsePayload: response.data,
        outputText,
      });
    };

    let endpointError: unknown = null;
    for (const candidate of endpointCandidates) {
      try {
        return await endpointCall(candidate);
      } catch (error) {
        if (error instanceof LlmPolicyViolationError) {
          throw error;
        }
        endpointError = error;
      }
    }
    if (endpointAccess.trust !== "official") {
      if (axios.isAxiosError(endpointError)) {
        const detail = normalizeError(endpointError.response?.data || endpointError.message);
        throw new Error(detail || "unknown Hugging Face endpoint error");
      }
      throw endpointError instanceof Error
        ? endpointError
        : new Error("unknown Hugging Face endpoint error");
    }
  }

  const routerAccess: LlmEndpointAccess = endpointAccess;
  const provider = await resolveProviderForModel(args.modelId, args.timeoutMs);
  if (provider) {
    try {
      const response = await axios.post(
        providerChatEndpoint(provider),
        {
          model: args.modelId,
          messages: [{ role: "user", content: args.prompt }],
          temperature,
          max_tokens: maxTokens,
          ...(typeof topP === "number" ? { top_p: topP } : {}),
        },
        llmAxiosRequestConfig({ access: routerAccess, timeoutMs: args.timeoutMs, headers }),
      );
      const content = extractChatCompletionContent(response.data);
      if (content && content.trim()) {
        return emitAudit({
          provider: `huggingface_router:${provider}`,
          endpointUrl: providerChatEndpoint(provider),
          requestPayload: {
            model: args.modelId,
            messages: [{ role: "user", content: args.prompt }],
            temperature,
            max_tokens: maxTokens,
            ...(typeof topP === "number" ? { top_p: topP } : {}),
          },
          responsePayload: response.data,
          outputText: content,
        });
      }
      throw new Error("empty chat completion response");
    } catch (error) {
      if (error instanceof LlmPolicyViolationError) {
        throw error;
      }
      if (axios.isAxiosError(error)) {
        const detail = normalizeError(error.response?.data || error.message);
        throw new Error(detail || "unknown provider chat completion error");
      }
      throw error;
    }
  }

  try {
    const response = await axios.post(
      inferenceFallbackEndpoint(args.modelId),
      {
        inputs: args.prompt,
        parameters: {
          temperature,
          ...(typeof topP === "number" ? { top_p: topP } : {}),
          ...(typeof topK === "number" ? { top_k: topK } : {}),
          ...(typeof minP === "number" ? { min_p: minP } : {}),
          do_sample: true,
          max_new_tokens: maxTokens,
          return_full_text: false,
        },
        options: {
          wait_for_model: true,
        },
      },
      llmAxiosRequestConfig({ access: routerAccess, timeoutMs: args.timeoutMs, headers }),
    );
    const outputText = extractHuggingFaceGeneratedText(response.data);
    return emitAudit({
      provider: "huggingface_fallback_inference",
      endpointUrl: inferenceFallbackEndpoint(args.modelId),
      requestPayload: {
        inputs: args.prompt,
        parameters: {
          temperature,
          ...(typeof topP === "number" ? { top_p: topP } : {}),
          ...(typeof topK === "number" ? { top_k: topK } : {}),
          ...(typeof minP === "number" ? { min_p: minP } : {}),
          do_sample: true,
          max_new_tokens: maxTokens,
          return_full_text: false,
        },
        options: {
          wait_for_model: true,
        },
      },
      responsePayload: response.data,
      outputText,
    });
  } catch (error) {
    if (error instanceof LlmPolicyViolationError) {
      throw error;
    }
    if (axios.isAxiosError(error)) {
      const detail = normalizeError(error.response?.data || error.message);
      throw new Error(detail || "unknown hf-inference error");
    }
    throw error;
  }
}
