import { llmGatewayService } from "../llmGateway/index.js";
import { readDen5n1kConfig } from "./config.js";
import {
  buildDen5n1kPrompt,
  DEN_5N1K_JSON_SCHEMA,
  parseAndValidateDen5n1kOutput,
} from "./prompt.js";
import {
  Den5n1kRewriteError,
  type Den5n1kDraft,
  type Rewrite5n1kDeps,
  type Rewrite5n1kRequest,
} from "./types.js";

function assertOllamaOnlyProvider(deps: Rewrite5n1kDeps): void {
  const override = String(deps.providerOverride || "").trim().toLowerCase();
  if (override && override !== "ollama") {
    throw new Den5n1kRewriteError(
      `DEN-98 5N1K stage allows free local Ollama only; paid provider "${override}" is forbidden`,
      "paid_llm_forbidden",
    );
  }
}

export async function rewriteStoryWith5n1k(
  request: Rewrite5n1kRequest,
  deps: Rewrite5n1kDeps = {},
): Promise<Den5n1kDraft> {
  assertOllamaOnlyProvider(deps);

  const items = Array.isArray(request?.items) ? request.items : [];
  if (items.length === 0) {
    throw new Den5n1kRewriteError("At least one evidence item is required for 5N1K rewrite", "missing_evidence");
  }

  const primaryUrl = String(request.primaryUrl || items[0]?.url || "").trim();
  if (!primaryUrl) {
    throw new Den5n1kRewriteError("Primary source URL is required for 5N1K rewrite", "missing_primary_url");
  }

  const baseConfig = readDen5n1kConfig(deps.env ?? process.env);
  const config = {
    ...baseConfig,
    ollamaBaseUrl: String(deps.ollamaBaseUrl || baseConfig.ollamaBaseUrl).trim(),
    ollamaModel: String(deps.ollamaModel || baseConfig.ollamaModel).trim(),
    minDurationSeconds: deps.minDurationSeconds ?? baseConfig.minDurationSeconds,
    maxDurationSeconds: deps.maxDurationSeconds ?? baseConfig.maxDurationSeconds,
  };

  const gateway = deps.llmGateway ?? llmGatewayService;
  const prompt = buildDen5n1kPrompt({ items, primaryUrl, config });
  const response = await gateway.runChat({
    provider: "ollama",
    endpointUrl: config.ollamaBaseUrl,
    model: config.ollamaModel,
    format: "json",
    jsonSchema: DEN_5N1K_JSON_SCHEMA,
    thinking: false,
    temperature: 0.2,
    maxTokens: 1_800,
    timeoutMs: deps.timeoutMs ?? 60_000,
    messages: [
      {
        role: "system",
        content: "You are a strict factual Turkish EV newsroom editor outputting only grounded JSON.",
      },
      {
        role: "user",
        content: prompt,
      },
    ],
  });

  if (String(response.provider || "").toLowerCase() !== "ollama") {
    throw new Den5n1kRewriteError(
      `Expected free local provider ollama, received "${String(response.provider)}"`,
      "paid_llm_forbidden",
    );
  }

  const validated = parseAndValidateDen5n1kOutput({
    rawJson: response.content,
    items,
    primaryUrl,
    config,
  });

  return {
    ...validated,
    provider: "ollama",
    model: String(response.model || config.ollamaModel),
    templateVersion: config.templateVersion,
    sourceUrl: primaryUrl,
  };
}
