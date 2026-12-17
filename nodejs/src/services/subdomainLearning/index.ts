export { createInMemorySubdomainLearningPorts } from "./adapters.js";
export {
  SubdomainLearningError,
  assertValidPlatform,
  assertValidSubdomain,
  buildSubdomainLearningOutboxEvent,
  classifyNewsSubdomain,
  computeProposedDeltas,
  createInitialWeightsRecord,
  createSeedSnapshot,
} from "./domain.js";
export type {
  SubdomainLearningOutboxPort,
  SubdomainLearningRepositoryPort,
} from "./ports.js";
export { SubdomainLearningService, parseSubdomainLearningEnabled } from "./service.js";
export {
  LEARNING_PLATFORMS,
  NEWS_SUBDOMAINS,
  SUBDOMAIN_LEARNING_LIMITS,
  type LearningLoopRunResult,
  type LearningPlatform,
  type NewsSubdomain,
  type RollbackWeightsCommand,
  type RunLearningLoopCommand,
  type SubdomainClassificationInput,
  type SubdomainEngagementSample,
  type SubdomainLearningOutboxEvent,
  type SubdomainLearningOutboxEventType,
  type SubdomainWeightDelta,
  type SubdomainWeightDeltaReason,
  type SubdomainWeightSnapshot,
} from "./types.js";
