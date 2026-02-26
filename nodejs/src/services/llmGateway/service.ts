import type { LlmGatewayPort, LlmProviderStrategyPort } from "./ports.js";
import type { LlmGatewayChatRequest, LlmGatewayPromptRequest, LlmGatewayProvider, LlmGatewayResponse } from "./types.js";

function normalizeProvider(raw: unknown): string {
  return String(raw ?? "").trim().toLowerCase();
}

export class LlmGatewayService implements LlmGatewayPort {
  private readonly providerMap: Map<LlmGatewayProvider, LlmProviderStrategyPort>;

  constructor(strategies: LlmProviderStrategyPort[]) {
    this.providerMap = new Map(strategies.map((strategy) => [strategy.provider, strategy]));
  }

  private resolve(provider: unknown): LlmProviderStrategyPort {
    const normalized = normalizeProvider(provider) as LlmGatewayProvider;
    const strategy = this.providerMap.get(normalized);
    if (!strategy) {
      throw new Error(`Unsupported LLM provider: ${normalizeProvider(provider) || "<empty>"}`);
    }
    return strategy;
  }

  async runPrompt(args: LlmGatewayPromptRequest): Promise<LlmGatewayResponse> {
    return this.resolve(args.provider).runPrompt(args);
  }

  async runChat(args: LlmGatewayChatRequest): Promise<LlmGatewayResponse> {
    return this.resolve(args.provider).runChat(args);
  }
}

