import { createBaselineTuningSnapshot } from "./domain.js";
import type { SelfOptimisationOutboxPort, SelfOptimisationRepositoryPort } from "./ports.js";
import type {
  ExperimentAssignment,
  ExperimentRecord,
  SelfOptimisationOutboxEvent,
  TuningSnapshot,
} from "./types.js";

/** In-memory repository for A/B experiments, deterministic assignments, and reversible tuning versions. */
export class InMemorySelfOptimisationRepository implements SelfOptimisationRepositoryPort {
  private readonly idempotency = new Map<string, unknown>();
  private readonly experiments = new Map<string, ExperimentRecord>();
  private readonly assignments = new Map<string, ExperimentAssignment>();
  private readonly tuningVersions = new Map<number, TuningSnapshot>();
  private activeVersion = 1;

  constructor(now: Date = new Date("2026-12-15T00:00:00Z")) {
    const baseline = createBaselineTuningSnapshot(now);
    this.tuningVersions.set(1, baseline);
  }

  async findIdempotency<T>(key: string): Promise<T | null> {
    return (this.idempotency.get(key) as T | undefined) ?? null;
  }

  async saveIdempotency<T>(key: string, value: T): Promise<void> {
    this.idempotency.set(key, value);
  }

  async getExperiment(experimentId: string): Promise<ExperimentRecord | null> {
    const found = this.experiments.get(experimentId);
    return found ? { ...found } : null;
  }

  async saveExperiment(experiment: ExperimentRecord): Promise<void> {
    this.experiments.set(experiment.experimentId, { ...experiment });
  }

  async getAssignment(experimentId: string, subjectId: string): Promise<ExperimentAssignment | null> {
    const found = this.assignments.get(`${experimentId}:${subjectId}`);
    return found ? { ...found } : null;
  }

  async saveAssignment(assignment: ExperimentAssignment): Promise<void> {
    this.assignments.set(`${assignment.experimentId}:${assignment.subjectId}`, { ...assignment });
  }

  async getActiveTuning(): Promise<TuningSnapshot> {
    const active = this.tuningVersions.get(this.activeVersion);
    if (!active) {
      throw new Error(`Missing active tuning version ${this.activeVersion}`);
    }
    return {
      ...active,
      trendWeights: { ...active.trendWeights },
      promptTemplates: { ...active.promptTemplates },
    };
  }

  async getTuningVersion(version: number): Promise<TuningSnapshot | null> {
    const found = this.tuningVersions.get(version);
    return found
      ? {
          ...found,
          trendWeights: { ...found.trendWeights },
          promptTemplates: { ...found.promptTemplates },
        }
      : null;
  }

  async saveTuningSnapshot(snapshot: TuningSnapshot): Promise<void> {
    this.tuningVersions.set(snapshot.version, {
      ...snapshot,
      trendWeights: { ...snapshot.trendWeights },
      promptTemplates: { ...snapshot.promptTemplates },
    });
    this.activeVersion = snapshot.version;
  }
}

/** In-memory CloudEvents outbox collector for self-optimisation events. */
export class InMemorySelfOptimisationOutbox implements SelfOptimisationOutboxPort {
  private readonly events: SelfOptimisationOutboxEvent[] = [];

  async enqueue(event: SelfOptimisationOutboxEvent): Promise<void> {
    this.events.push(event);
  }

  list(): SelfOptimisationOutboxEvent[] {
    return [...this.events];
  }
}
