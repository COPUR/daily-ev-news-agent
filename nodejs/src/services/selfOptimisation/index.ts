export {
  SELF_OPTIMISATION_ASYNCAPI_CONTRACT,
  SELF_OPTIMISATION_OPENAPI_CONTRACT,
} from "./contracts.js";
export {
  DEFAULT_TREND_WEIGHTS,
  SelfOptimisationError,
  assertNonEmptyText,
  assertValidDimension,
  buildSelfOptimisationOutboxEvent,
  createBaselineTuningSnapshot,
  mergeTrendWeights,
  selectDeterministicVariantId,
  validateCreateExperimentCommand,
  validateMetricSamples,
  type SelfOptimisationErrorCode,
} from "./domain.js";
export {
  InMemorySelfOptimisationOutbox,
  InMemorySelfOptimisationRepository,
} from "./adapters.js";
export { SelfOptimisationService, parseSelfOptimisationEnabled } from "./service.js";
export type {
  SelfOptimisationOutboxPort,
  SelfOptimisationRepositoryPort,
} from "./ports.js";
export {
  OPTIMISATION_DIMENSIONS,
  SELF_OPTIMISATION_IO_BUDGETS,
  type AssignSubjectCommand,
  type ConcludeExperimentCommand,
  type CreateExperimentCommand,
  type ExperimentAssignment,
  type ExperimentRecord,
  type ExperimentStatus,
  type ExperimentVariantSpec,
  type OptimisationDimension,
  type PromptPatchSpec,
  type RollbackTuningCommand,
  type SelfOptimisationCloudEventsHeaders,
  type SelfOptimisationOutboxEvent,
  type SelfOptimisationTelemetryEvent,
  type TrendWeights,
  type TuningSnapshot,
  type VariantMetricSample,
} from "./types.js";
