import type {
  ExperimentAssignment,
  ExperimentRecord,
  SelfOptimisationOutboxEvent,
  TuningSnapshot,
} from "./types.js";

export interface SelfOptimisationRepositoryPort {
  findIdempotency<T>(key: string): Promise<T | null>;
  saveIdempotency<T>(key: string, value: T): Promise<void>;
  getExperiment(experimentId: string): Promise<ExperimentRecord | null>;
  saveExperiment(experiment: ExperimentRecord): Promise<void>;
  getAssignment(experimentId: string, subjectId: string): Promise<ExperimentAssignment | null>;
  saveAssignment(assignment: ExperimentAssignment): Promise<void>;
  getActiveTuning(): Promise<TuningSnapshot>;
  getTuningVersion(version: number): Promise<TuningSnapshot | null>;
  saveTuningSnapshot(snapshot: TuningSnapshot): Promise<void>;
}

export interface SelfOptimisationOutboxPort {
  enqueue(event: SelfOptimisationOutboxEvent): Promise<void>;
}
