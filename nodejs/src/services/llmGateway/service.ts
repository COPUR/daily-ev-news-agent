import type { LlmGatewayPort, LlmProviderStrategyPort } from "./ports.js";
import type {
  LlmGatewayChatRequest,
  LlmGatewayPromptRequest,
  LlmGatewayProvider,
  LlmGatewayResponse,
  LlmGatewayTaskExecutionPolicy,
  LlmGatewayTaskRequest,
  LlmGatewayTaskResponse,
} from "./types.js";
import {
  assertBoundedLlmResponse,
  normalizeLlmChatRequest,
  normalizeLlmPromptRequest,
} from "./limits.js";

function normalizeProvider(raw: unknown): string {
  return String(raw ?? "").trim().toLowerCase();
}

function normalizeTaskId(raw: unknown): string {
  const taskId = String(raw ?? "").trim();
  if (!/^[a-z][a-z0-9._-]{2,127}$/.test(taskId)) {
    throw new Error("LLM task id must contain 3-128 lowercase letters, numbers, dots, underscores, or hyphens");
  }
  return taskId;
}

function normalizeTaskPolicy(raw: LlmGatewayTaskExecutionPolicy): LlmGatewayTaskResponse["task"] {
  const id = normalizeTaskId(raw?.id);
  const toolMode = raw?.toolMode ?? "none";
  if (toolMode !== "none" && toolMode !== "named-allowlist") {
    throw new Error(`Unsupported LLM task tool mode: ${String(toolMode)}`);
  }

  const allowedToolNames = [...new Set((raw?.allowedToolNames || [])
    .map((item) => String(item || "").trim())
    .filter(Boolean))];
  for (const toolName of allowedToolNames) {
    if (!/^[a-z][a-z0-9._-]{2,127}$/.test(toolName)) {
      throw new Error(`Invalid LLM task tool name: ${toolName}`);
    }
  }
  if (toolMode === "none" && allowedToolNames.length > 0) {
    throw new Error("Tool-free LLM tasks cannot declare allowed tools");
  }
  if (toolMode === "named-allowlist") {
    if (allowedToolNames.length === 0) {
      throw new Error("Named-allowlist LLM tasks require at least one allowed tool");
    }
    throw new Error("LLM task tool execution is not enabled; register an audited tool adapter first");
  }
  return { id, toolMode, allowedToolNames };
}

export class LlmGatewayService implements LlmGatewayPort {
  private readonly providerMap: Map<LlmGatewayProvider, LlmProviderStrategyPort>;
  private activeInvocations = 0;
  private readonly maxConcurrentInvocations = 8;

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
    const normalized = normalizeLlmPromptRequest(args);
    return this.runBounded(() => this.resolve(normalized.provider).runPrompt(normalized));
  }

  async runChat(args: LlmGatewayChatRequest): Promise<LlmGatewayResponse> {
    const normalized = normalizeLlmChatRequest(args);
    return this.runBounded(() => this.resolve(normalized.provider).runChat(normalized));
  }

  private async runBounded(run: () => Promise<LlmGatewayResponse>): Promise<LlmGatewayResponse> {
    if (this.activeInvocations >= this.maxConcurrentInvocations) {
      throw new Error("LLM gateway concurrency capacity is exhausted");
    }
    this.activeInvocations += 1;
    try {
      return assertBoundedLlmResponse(await run());
    } finally {
      this.activeInvocations -= 1;
    }
  }

  async executeTask(args: LlmGatewayTaskRequest): Promise<LlmGatewayTaskResponse> {
    const task = normalizeTaskPolicy(args.task);
    const { task: _task, ...chatRequest } = args;
    const response = await this.runChat(chatRequest);
    return {
      ...response,
      policyAudit: response.policyAudit
        ? {
            ...response.policyAudit,
            metadata: {
              ...response.policyAudit.metadata,
              taskId: task.id,
              toolMode: task.toolMode,
              allowedToolNames: task.allowedToolNames,
            },
          }
        : undefined,
      task,
    };
  }
}
