import { LlmGatewayService } from "./service.js";
import { createDefaultLlmProviderStrategies } from "./strategies.js";

let singleton: LlmGatewayService | null = null;

export function llmGateway() {
  if (!singleton) {
    singleton = new LlmGatewayService(createDefaultLlmProviderStrategies());
  }
  return singleton;
}

export const llmGatewayService = llmGateway();

export { LlmGatewayService } from "./service.js";
export type {
  LlmGatewayChatRequest,
  LlmGatewayContentPart,
  LlmGatewayMessage,
  LlmGatewayPromptRequest,
  LlmGatewayProvider,
  LlmGatewayResponse,
  LlmGatewayTaskExecutionPolicy,
  LlmGatewayTaskRequest,
  LlmGatewayTaskResponse,
  LlmGatewayTaskToolMode,
} from "./types.js";
export type { LlmGatewayPort, LlmProviderStrategyPort } from "./ports.js";
export { buildSingleTurnPrompt, createDefaultLlmProviderStrategies } from "./strategies.js";
export {
  LlmPolicyViolationError,
  assertPolicyAllowed,
  buildPromptPolicyAudit,
  buildResponsePolicyAudit,
  createLlmPolicyAuditSnapshot,
  llmPolicyVersion,
  type LlmPolicyAuditSnapshot,
  type LlmPolicyClauseResult,
  type LlmPolicyEvaluation,
  type LlmPolicyTextAudit,
} from "./policy.js";
