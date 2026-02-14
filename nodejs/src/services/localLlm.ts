import axios from "axios";
import { env } from "../config/env.js";

export type LocalLlmChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

function normalizeBaseUrl(value: string): string {
  return String(value || "").trim().replace(/\/+$/, "");
}

function resolveChatCompletionUrl(baseUrl: string): string {
  const clean = normalizeBaseUrl(baseUrl);
  if (!clean) {
    throw new Error("LOCAL_LLM_BASE_URL is not configured");
  }
  if (clean.includes("/v1/chat/completions")) {
    return clean;
  }
  if (clean.endsWith("/v1")) {
    return `${clean}/chat/completions`;
  }
  return `${clean}/v1/chat/completions`;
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

function extractChatCompletion(data: unknown): { content: string | null; reasoning: string | null } {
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

export async function localChatCompletion(args: {
  endpointUrl?: string;
  apiKey?: string;
  model?: string;
  messages: LocalLlmChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}): Promise<{
  endpointUrl: string;
  model: string;
  durationMs: number;
  request: unknown;
  response: unknown;
  content: string;
  reasoning: string | null;
}> {
  const endpointUrl = normalizeBaseUrl(args.endpointUrl || env.LOCAL_LLM_BASE_URL);
  const model = String(args.model || env.LOCAL_LLM_MODEL || "local-model");
  const temperature = typeof args.temperature === "number" ? args.temperature : 0.6;
  const maxTokens = typeof args.maxTokens === "number" ? args.maxTokens : 1200;
  const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : env.LOCAL_LLM_TIMEOUT_SECONDS * 1000;
  const apiKey = String(args.apiKey || env.LOCAL_LLM_API_KEY || "").trim();

  const url = resolveChatCompletionUrl(endpointUrl);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const requestBody = {
    model,
    messages: args.messages,
    temperature,
    max_tokens: maxTokens,
    stream: false,
  };

  const startedAt = Date.now();
  try {
    const response = await axios.post(url, requestBody, { timeout: timeoutMs, headers });
    const { content, reasoning } = extractChatCompletion(response.data);
    const trimmed = (content || "").trim();
    const trimmedReasoning = (reasoning || "").trim();
    const finalContent = trimmed || trimmedReasoning;
    if (!finalContent) {
      throw new Error("empty chat completion response");
    }

    return {
      endpointUrl,
      model,
      durationMs: Date.now() - startedAt,
      request: { url, headers: apiKey ? { Authorization: "[REDACTED]" } : {}, body: requestBody },
      response: response.data,
      content: finalContent,
      reasoning: trimmedReasoning || null,
    };
  } catch (error) {
    if (axios.isAxiosError(error)) {
      const detail = normalizeError(error.response?.data || error.message);
      throw new Error(detail || "unknown local LLM error");
    }
    throw error;
  }
}

