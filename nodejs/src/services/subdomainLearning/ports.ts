import type {
  LearningLoopRunResult,
  LearningPlatform,
  QuarantinedEngagementSample,
  SubdomainLearningOutboxEvent,
  SubdomainWeightSnapshot,
} from "./types.js";

export interface SubdomainLearningRepositoryPort {
  getLatestVersion(platform: LearningPlatform): Promise<SubdomainWeightSnapshot | null>;
  getVersion(platform: LearningPlatform, version: number): Promise<SubdomainWeightSnapshot | null>;
  listVersions(platform: LearningPlatform): Promise<SubdomainWeightSnapshot[]>;
  saveVersion(snapshot: SubdomainWeightSnapshot): Promise<void>;
  findRunByIdempotencyKey(idempotencyKey: string): Promise<LearningLoopRunResult | null>;
  saveRunResult(result: LearningLoopRunResult): Promise<void>;
  findRollbackByIdempotencyKey(idempotencyKey: string): Promise<SubdomainWeightSnapshot | null>;
  saveRollbackResult(idempotencyKey: string, snapshot: SubdomainWeightSnapshot): Promise<void>;
  saveQuarantinedSamples(records: QuarantinedEngagementSample[]): Promise<void>;
  listQuarantinedSamples(platform: LearningPlatform): Promise<QuarantinedEngagementSample[]>;
}

export interface SubdomainLearningOutboxPort {
  append(event: SubdomainLearningOutboxEvent): Promise<void>;
}
