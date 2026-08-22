import type { LlmPolicyAuditSnapshot } from "./policy.js";

export type LlmGatewayProvider = "local" | "huggingface" | "openai" | "anthropic" | "xai" | "ollama";

export type LlmGatewayContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } };

export type LlmGatewayMessage = {
  role: "system" | "user" | "assistant";
  content: string | LlmGatewayContentPart[];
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
  jsonSchema?: Record<string, unknown>;
  thinking?: boolean;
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
  format?: "json" | "text";
  jsonSchema?: Record<string, unknown>;
  thinking?: boolean;
};

export type LlmGatewayTaskToolMode = "none" | "named-allowlist";

export type LlmGatewayTaskExecutionPolicy = {
  id: string;
  toolMode?: LlmGatewayTaskToolMode;
  allowedToolNames?: string[];
};

export type LlmGatewayTaskRequest = LlmGatewayChatRequest & {
  task: LlmGatewayTaskExecutionPolicy;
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

export type LlmGatewayTaskResponse = LlmGatewayResponse & {
  task: {
    id: string;
    toolMode: LlmGatewayTaskToolMode;
    allowedToolNames: string[];
  };
};
