import type {
  CreateMessageRequestParams,
  CreateMessageResult,
  SamplingMessageContentBlock,
} from "@modelcontextprotocol/sdk/types.js";
import type { LlmGatewayPort } from "../services/llmGateway/ports.js";
import type {
  LlmGatewayMessage,
  LlmGatewayProvider,
} from "../services/llmGateway/types.js";

export const EDITORIAL_SAMPLING_CLIENT_MAX_TOKENS = 900;

const PROVIDERS = ["local", "ollama", "huggingface", "openai", "anthropic", "xai"] as const;
const MAX_MESSAGES = 8;
const MAX_PROMPT_CHARACTERS = 24_000;

export type EditorialSamplingClientConfig = {
  provider: LlmGatewayProvider;
  model: string;
  endpointUrl?: string;
  timeoutMs: number;
};

function configuredProvider(value: unknown): LlmGatewayProvider {
  const provider = String(value || "ollama").trim().toLowerCase();
  if (!(PROVIDERS as readonly string[]).includes(provider)) {
    throw new Error(`Unsupported editorial sampling provider: ${provider || "<empty>"}`);
  }
  return provider as LlmGatewayProvider;
}

function modelDefault(provider: LlmGatewayProvider, source: NodeJS.ProcessEnv): string {
  if (provider === "openai") return String(source.OPENAI_MODEL || "gpt-4o-mini");
  if (provider === "anthropic") return String(source.ANTHROPIC_MODEL || "claude-sonnet-5");
  if (provider === "xai") return String(source.XAI_MODEL || "grok-4-0709");
  if (provider === "huggingface") return String(source.HUGGINGFACE_MODEL_ID || "");
  if (provider === "ollama") return String(source.OLLAMA_MODEL || source.LOCAL_LLM_MODEL || "qwen3.8:latest");
  return String(source.LOCAL_LLM_MODEL || source.OLLAMA_MODEL || "qwen3.8:latest");
}

export function resolveEditorialSamplingClientConfig(
  source: NodeJS.ProcessEnv = process.env,
): EditorialSamplingClientConfig {
  const provider = configuredProvider(source.EDITORIAL_SAMPLING_PROVIDER);
  const model = String(source.EDITORIAL_SAMPLING_MODEL || modelDefault(provider, source)).trim();
  if (!model || !/^[a-zA-Z0-9._:/-]{1,160}$/.test(model)) {
    throw new Error("Editorial sampling model identifier is missing or invalid.");
  }
  const endpointUrl = String(source.EDITORIAL_SAMPLING_ENDPOINT_URL || "").trim() || undefined;
  const requestedTimeout = Number(source.EDITORIAL_SAMPLING_TIMEOUT_SECONDS || 300);
  const timeoutMs = Math.max(5, Math.min(600, Number.isFinite(requestedTimeout) ? requestedTimeout : 300)) * 1_000;
  return { provider, model, endpointUrl, timeoutMs };
}

function messageText(content: SamplingMessageContentBlock | SamplingMessageContentBlock[]): string {
  const blocks = Array.isArray(content) ? content : [content];
  if (!blocks.length || blocks.some((block) => block.type !== "text")) {
    throw new Error("Editorial sampling accepts text-only messages.");
  }
  return blocks.map((block) => block.type === "text" ? block.text : "").join("\n").trim();
}

function toGatewayMessages(params: CreateMessageRequestParams): LlmGatewayMessage[] {
  if (!params.messages.length || params.messages.length > MAX_MESSAGES) {
    throw new Error(`Editorial sampling requires 1-${MAX_MESSAGES} messages.`);
  }
  if (params.tools || params.toolChoice) throw new Error("Editorial sampling does not permit model tool use.");
  if (params.includeContext && params.includeContext !== "none") {
    throw new Error("Editorial sampling does not permit automatic MCP context inclusion.");
  }

  const messages: LlmGatewayMessage[] = [];
  if (params.systemPrompt) {
    messages.push({ role: "system", content: String(params.systemPrompt).trim() });
  }
  for (const message of params.messages) {
    const text = messageText(message.content);
    if (!text) throw new Error("Editorial sampling message text is empty.");
    messages.push({ role: message.role, content: text });
  }
  const totalCharacters = messages.reduce((total, message) => total + String(message.content).length, 0);
  if (totalCharacters > MAX_PROMPT_CHARACTERS) {
    throw new Error(`Editorial sampling prompt exceeds ${MAX_PROMPT_CHARACTERS} characters.`);
  }
  return messages;
}

function requestsJson(params: CreateMessageRequestParams): boolean {
  if (!params.metadata || typeof params.metadata !== "object") return false;
  const metadata = params.metadata as Record<string, unknown>;
  return metadata.workflow === "daily-ev-news-localization" && metadata.outputFormat === "json";
}

export function createEditorialSamplingCallback(
  gateway: LlmGatewayPort,
  config: EditorialSamplingClientConfig = resolveEditorialSamplingClientConfig(),
): (params: CreateMessageRequestParams) => Promise<CreateMessageResult> {
  return async (params) => {
    const maxTokens = Math.max(1, Math.min(
      EDITORIAL_SAMPLING_CLIENT_MAX_TOKENS,
      Math.floor(Number(params.maxTokens) || EDITORIAL_SAMPLING_CLIENT_MAX_TOKENS),
    ));
    const response = await gateway.runChat({
      provider: config.provider,
      model: config.model,
      endpointUrl: config.endpointUrl,
      messages: toGatewayMessages(params),
      temperature: Math.max(0, Math.min(1, Number(params.temperature) || 0)),
      maxTokens,
      timeoutMs: config.timeoutMs,
      format: requestsJson(params) ? "json" : "text",
      thinking: false,
    });
    const text = String(response.content || "").trim();
    if (!text) throw new Error("Editorial sampling provider returned empty text.");
    return {
      role: "assistant",
      model: String(response.model || config.model).slice(0, 160),
      content: { type: "text", text },
      stopReason: "endTurn",
    };
  };
}
