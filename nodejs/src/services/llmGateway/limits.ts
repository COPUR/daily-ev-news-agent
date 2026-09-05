import net from "node:net";
import type {
  LlmGatewayChatRequest,
  LlmGatewayContentPart,
  LlmGatewayMessage,
  LlmGatewayPromptRequest,
  LlmGatewayResponse,
} from "./types.js";

export const LLM_GATEWAY_MAX_OUTPUT_TOKENS = 900;
export const LLM_GATEWAY_MAX_INPUT_CHARACTERS = 60_000;
export const LLM_GATEWAY_MAX_MESSAGE_CHARACTERS = 20_000;
export const LLM_GATEWAY_MAX_MESSAGES = 48;
export const LLM_GATEWAY_MAX_RESPONSE_CHARACTERS = 40_000;
export const LLM_GATEWAY_MAX_TIMEOUT_MS = 120_000;

function boundedOptionalNumber(
  value: unknown,
  name: string,
  minimum: number,
  maximum: number,
  integer = false,
): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  if (value < minimum || value > maximum || (integer && !Number.isInteger(value))) {
    throw new Error(`${name} must be ${integer ? "an integer " : ""}between ${minimum} and ${maximum}`);
  }
  return value;
}

function normalizedModel(value: unknown): string | undefined {
  if (value == null) return undefined;
  const model = String(value).trim();
  if (!model || model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) {
    throw new Error("LLM model must be a non-empty bounded identifier");
  }
  return model;
}

function normalizedImagePart(part: Extract<LlmGatewayContentPart, { type: "image_url" }>): LlmGatewayContentPart {
  const rawUrl = String(part.image_url?.url || "").trim();
  if (!rawUrl || rawUrl.length > 2_048) throw new Error("LLM image URL is missing or too long");
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("LLM image URL must be an absolute HTTPS URL");
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    parsed.protocol !== "https:"
    || parsed.username
    || parsed.password
    || parsed.hash
    || net.isIP(hostname) !== 0
    || hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname.endsWith(".local")
    || hostname.endsWith(".internal")
  ) {
    throw new Error("LLM image URL must use a public HTTPS hostname without credentials");
  }
  const detail = part.image_url.detail;
  if (detail != null && !["auto", "low", "high"].includes(detail)) {
    throw new Error("LLM image detail is invalid");
  }
  return { type: "image_url", image_url: { url: parsed.toString(), ...(detail ? { detail } : {}) } };
}

function normalizeMessages(messages: unknown): LlmGatewayMessage[] {
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > LLM_GATEWAY_MAX_MESSAGES) {
    throw new Error(`LLM messages must contain 1-${LLM_GATEWAY_MAX_MESSAGES} entries`);
  }
  let totalCharacters = 0;
  const normalized = messages.map((rawMessage, index) => {
    if (!rawMessage || typeof rawMessage !== "object") throw new Error(`LLM message ${index} is invalid`);
    const role = String((rawMessage as LlmGatewayMessage).role || "");
    if (!(["system", "user", "assistant"] as string[]).includes(role)) {
      throw new Error(`LLM message ${index} role is invalid`);
    }
    const rawContent = (rawMessage as LlmGatewayMessage).content;
    if (typeof rawContent === "string") {
      if (!rawContent.trim() || rawContent.length > LLM_GATEWAY_MAX_MESSAGE_CHARACTERS) {
        throw new Error(`LLM message ${index} text is empty or exceeds ${LLM_GATEWAY_MAX_MESSAGE_CHARACTERS} characters`);
      }
      totalCharacters += rawContent.length;
      return { role: role as LlmGatewayMessage["role"], content: rawContent };
    }
    if (!Array.isArray(rawContent) || rawContent.length < 1 || rawContent.length > 8) {
      throw new Error(`LLM message ${index} content parts are invalid`);
    }
    const content = rawContent.map((rawPart, partIndex): LlmGatewayContentPart => {
      if (!rawPart || typeof rawPart !== "object") throw new Error(`LLM message ${index} part ${partIndex} is invalid`);
      if (rawPart.type === "text") {
        const text = String(rawPart.text || "");
        if (!text.trim() || text.length > LLM_GATEWAY_MAX_MESSAGE_CHARACTERS) {
          throw new Error(`LLM message ${index} text part is empty or too long`);
        }
        totalCharacters += text.length;
        return { type: "text", text };
      }
      if (rawPart.type === "image_url") {
        const imagePart = normalizedImagePart(rawPart);
        totalCharacters += imagePart.type === "image_url" ? imagePart.image_url.url.length : 0;
        return imagePart;
      }
      throw new Error(`LLM message ${index} part ${partIndex} type is invalid`);
    });
    return { role: role as LlmGatewayMessage["role"], content };
  });
  if (totalCharacters > LLM_GATEWAY_MAX_INPUT_CHARACTERS) {
    throw new Error(`LLM input exceeds ${LLM_GATEWAY_MAX_INPUT_CHARACTERS} characters`);
  }
  return normalized;
}

function normalizeCommon<T extends LlmGatewayPromptRequest | LlmGatewayChatRequest>(args: T): T {
  if (!args || typeof args !== "object") throw new Error("LLM request is required");
  const maxTokens = boundedOptionalNumber(
    args.maxTokens ?? LLM_GATEWAY_MAX_OUTPUT_TOKENS,
    "LLM maxTokens",
    1,
    LLM_GATEWAY_MAX_OUTPUT_TOKENS,
    true,
  )!;
  const temperature = boundedOptionalNumber(args.temperature, "LLM temperature", 0, 2);
  const timeoutMs = boundedOptionalNumber(args.timeoutMs, "LLM timeoutMs", 1_000, LLM_GATEWAY_MAX_TIMEOUT_MS, true);
  const topP = boundedOptionalNumber(args.topP, "LLM topP", 0, 1);
  const topK = boundedOptionalNumber(args.topK, "LLM topK", 1, 1_000, true);
  const minP = boundedOptionalNumber(args.minP, "LLM minP", 0, 1);
  const model = normalizedModel(args.model);
  if (args.apiKey != null && (typeof args.apiKey !== "string" || args.apiKey.length > 16_384)) {
    throw new Error("LLM API credential is invalid");
  }
  if (args.format != null && args.format !== "json" && args.format !== "text") {
    throw new Error("LLM format is invalid");
  }
  if (args.jsonSchema != null) {
    let serialized = "";
    try {
      serialized = JSON.stringify(args.jsonSchema);
    } catch {
      throw new Error("LLM JSON schema must be serializable");
    }
    if (serialized.length > 32_000) throw new Error("LLM JSON schema exceeds 32000 characters");
  }
  return {
    ...args,
    maxTokens,
    ...(temperature === undefined ? {} : { temperature }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(topP === undefined ? {} : { topP }),
    ...(topK === undefined ? {} : { topK }),
    ...(minP === undefined ? {} : { minP }),
    ...(model === undefined ? {} : { model }),
  };
}

export function normalizeLlmPromptRequest(args: LlmGatewayPromptRequest): LlmGatewayPromptRequest {
  const common = normalizeCommon(args);
  const prompt = typeof args.prompt === "string" ? args.prompt : "";
  if (!prompt.trim() || prompt.length > LLM_GATEWAY_MAX_INPUT_CHARACTERS) {
    throw new Error(`LLM prompt is empty or exceeds ${LLM_GATEWAY_MAX_INPUT_CHARACTERS} characters`);
  }
  return { ...common, prompt };
}

export function normalizeLlmChatRequest(args: LlmGatewayChatRequest): LlmGatewayChatRequest {
  return { ...normalizeCommon(args), messages: normalizeMessages(args.messages) };
}

export function assertBoundedLlmResponse(response: LlmGatewayResponse): LlmGatewayResponse {
  if (typeof response.content !== "string" || !response.content.trim()) {
    throw new Error("LLM provider returned empty content");
  }
  if (response.content.length > LLM_GATEWAY_MAX_RESPONSE_CHARACTERS) {
    throw new Error(`LLM response exceeds ${LLM_GATEWAY_MAX_RESPONSE_CHARACTERS} characters`);
  }
  if (response.reasoning != null && response.reasoning.length > LLM_GATEWAY_MAX_RESPONSE_CHARACTERS) {
    throw new Error(`LLM reasoning exceeds ${LLM_GATEWAY_MAX_RESPONSE_CHARACTERS} characters`);
  }
  return response;
}
