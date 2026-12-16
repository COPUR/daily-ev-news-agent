import { env } from "../../config/env.js";
import {
  MongoScraperImprovementEvidenceReader,
  MongoScraperImprovementRepository,
} from "../../infrastructure/mongodb/scraperImprovementRepository.js";
import { createScraperImprovementApplication } from "./application.js";
import { planScraperImprovementWithLlm } from "./planner.js";
import type { LlmGatewayProvider } from "../llmGateway/index.js";

let localPlannerQueue: Promise<void> = Promise.resolve();

function serializeLocalPlanner<T>(operation: () => Promise<T>): Promise<T> {
  const result = localPlannerQueue.then(operation, operation);
  localPlannerQueue = result.then(() => undefined, () => undefined);
  return result;
}

function configuredModel(provider: LlmGatewayProvider): string | undefined {
  if (provider === "ollama") return env.OLLAMA_MODEL;
  if (provider === "openai") return env.OPENAI_MODEL;
  if (provider === "huggingface") return env.HUGGINGFACE_MODEL_ID;
  if (provider === "xai") return env.XAI_MODEL;
  return env.LOCAL_LLM_MODEL;
}

const repository = new MongoScraperImprovementRepository();

export const scraperImprovementApplication = createScraperImprovementApplication({
  repository,
  evidenceReader: new MongoScraperImprovementEvidenceReader(),
  planner: {
    plan(input) {
      if (!env.SCRAPER_IMPROVEMENT_PROPOSALS_ENABLED || env.LLM_PROVIDER === "none") {
        throw new Error("scraper improvement proposals are disabled");
      }
      const provider = env.LLM_PROVIDER as LlmGatewayProvider;
      const operation = () => planScraperImprovementWithLlm(input, {
        provider,
        endpointUrl: provider === "local" ? env.LOCAL_LLM_BASE_URL : provider === "ollama" ? env.OLLAMA_BASE_URL : undefined,
        model: configuredModel(provider),
        timeoutMs: env.SCRAPER_IMPROVEMENT_TIMEOUT_SECONDS * 1_000,
      });
      return provider === "local" || provider === "ollama" ? serializeLocalPlanner(operation) : operation();
    },
  },
});

export type ScraperImprovementApplication = typeof scraperImprovementApplication;
export * from "./application.js";
export * from "./governance.js";
export * from "./workflow.js";
export * from "./events.js";
export * from "./restrictedConsumer.js";
export { planScraperImprovementWithLlm } from "./planner.js";
