import type { LlmPolicyAuditSnapshot } from "./policy.js";

export type LlmGatewayProvider = "local" | "huggingface" | "openai" | "xai" | "ollama";

export type LlmGatewayMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type LlmGatewayPromptRequest = {
  provider: LlmGatewayProvider;
  prompt: string;
  endpointUrl?: string;
  apiKey?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  format?: "json" | "text";
};

export type LlmGatewayChatRequest = {
  provider: LlmGatewayProvider;
  messages: LlmGatewayMessage[];
  endpointUrl?: string;
  apiKey?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  topP?: number;
  topK?: number;
  minP?: number;
};

export type LlmGatewayResponse = {
  provider: LlmGatewayProvider;
  endpointUrl: string | null;
  model: string;
  durationMs: number;
  request: unknown;
  response: unknown;
  content: string;
  reasoning: string | null;
  policyAudit?: LlmPolicyAuditSnapshot;
};
