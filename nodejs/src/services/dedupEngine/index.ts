import { env } from "../../config/env.js";
import { MongoDedupClusterQueryRepository } from "../../infrastructure/mongodb/dedupClusterQueryRepository.js";
import { createConfiguredDedupAiJudge } from "./aiJudge.js";
import { DedupClusterQueryService } from "./clusterQueryService.js";
import { DEFAULT_DEDUP_DECISION_POLICY } from "./domain.js";
import { MongooseDedupArticleGateway } from "./mongooseGateway.js";
import { DedupEngineMongoRepository } from "./repository.js";
import { DedupEngineService } from "./service.js";

const dedupDecisionPolicy = {
  ...DEFAULT_DEDUP_DECISION_POLICY,
  aiConfidenceThreshold: Math.max(0, Math.min(1, Number(env.DEDUP_AI_CONFIDENCE_THRESHOLD || DEFAULT_DEDUP_DECISION_POLICY.aiConfidenceThreshold))),
  aiMaxAdjudicationsPerRun: Math.max(0, Math.floor(Number(env.DEDUP_AI_MAX_ADJUDICATIONS_PER_RUN))),
};

export const dedupEngineService = new DedupEngineService(
  new MongooseDedupArticleGateway(),
  new DedupEngineMongoRepository(),
  undefined,
  createConfiguredDedupAiJudge(),
  dedupDecisionPolicy,
);

let clusterQuerySingleton: DedupClusterQueryService | null = null;

export function dedupClusterQueryService(): DedupClusterQueryService {
  if (!clusterQuerySingleton) {
    clusterQuerySingleton = new DedupClusterQueryService(new MongoDedupClusterQueryRepository());
  }
  return clusterQuerySingleton;
}

export { DedupClusterQueryService };
