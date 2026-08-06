import type {
  LlmGatewayChatRequest,
  LlmGatewayPromptRequest,
  LlmGatewayProvider,
  LlmGatewayResponse,
  LlmGatewayTaskRequest,
  LlmGatewayTaskResponse,
} from "./types.js";

export interface LlmProviderStrategyPort {
  readonly provider: LlmGatewayProvider;
  runPrompt(args: LlmGatewayPromptRequest): Promise<LlmGatewayResponse>;
  runChat(args: LlmGatewayChatRequest): Promise<LlmGatewayResponse>;
}

export interface LlmGatewayPort {
  runPrompt(args: LlmGatewayPromptRequest): Promise<LlmGatewayResponse>;
  runChat(args: LlmGatewayChatRequest): Promise<LlmGatewayResponse>;
  executeTask(args: LlmGatewayTaskRequest): Promise<LlmGatewayTaskResponse>;
}
