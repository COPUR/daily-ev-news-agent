import { env } from "../../config/env.js";
import { prisma } from "../../db/client.js";
import { createConfiguredDedupAiJudge } from "./aiJudge.js";
import { DEFAULT_DEDUP_DECISION_POLICY } from "./domain.js";
import { PrismaDedupArticleGateway } from "./prismaGateway.js";
import { DedupEngineNoSqlRepository } from "./repository.js";
import { DedupEngineService } from "./service.js";

const dedupDecisionPolicy = {
  ...DEFAULT_DEDUP_DECISION_POLICY,
  aiConfidenceThreshold: Math.max(0, Math.min(1, Number(env.DEDUP_AI_CONFIDENCE_THRESHOLD || DEFAULT_DEDUP_DECISION_POLICY.aiConfidenceThreshold))),
};

export const dedupEngineService = new DedupEngineService(
  new PrismaDedupArticleGateway(prisma),
  new DedupEngineNoSqlRepository(),
  undefined,
  createConfiguredDedupAiJudge(),
  dedupDecisionPolicy,
);
