import {
  SelfOptimisationError,
  assertNonEmptyText,
  buildSelfOptimisationOutboxEvent,
  mergeTrendWeights,
  selectDeterministicVariantId,
  validateCreateExperimentCommand,
  validateMetricSamples,
} from "./domain.js";
import type { SelfOptimisationOutboxPort, SelfOptimisationRepositoryPort } from "./ports.js";
import type {
  AssignSubjectCommand,
  ConcludeExperimentCommand,
  CreateExperimentCommand,
  ExperimentAssignment,
  ExperimentRecord,
  RollbackTuningCommand,
  TuningSnapshot,
} from "./types.js";

/**
 * Orchestrates idempotent A/B experiments (topics, titles, thumbnails, posting_time),
 * CloudEvents outbox emission (`experiment.assigned.v1`, `experiment.concluded.v1`),
 * and reversible versioned trend weight & prompt feedback behind a kill-switch flag.
 */
export class SelfOptimisationService {
  private sequence = 0;
  private readonly enabled: boolean;

  constructor(
    private readonly repo: SelfOptimisationRepositoryPort,
    private readonly outbox: SelfOptimisationOutboxPort,
    private readonly now: () => Date = () => new Date(),
    options: { enabled?: boolean } = {},
  ) {
    this.enabled = options.enabled ?? String(process.env.SELF_OPTIMISATION_ENABLED ?? "true").toLowerCase() !== "false";
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new SelfOptimisationError(
        503,
        "self_optimisation_disabled",
        "Self-optimisation loop is disabled by kill switch (SELF_OPTIMISATION_ENABLED=false)",
      );
    }
  }

  async getActiveTuning(): Promise<TuningSnapshot> {
    return this.repo.getActiveTuning();
  }

  async createExperiment(command: CreateExperimentCommand): Promise<ExperimentRecord> {
    this.assertEnabled();
    const { idempotencyKey, experimentId, dimension, hypothesis } = validateCreateExperimentCommand(command);
    const existing = await this.repo.findIdempotency<ExperimentRecord>(`create:${idempotencyKey}`);
    if (existing) {
      return { ...existing, deduplicated: true };
    }

    const existingExp = await this.repo.getExperiment(experimentId);
    if (existingExp) {
      throw new SelfOptimisationError(400, "invalid_experiment", `Experiment '${experimentId}' already exists`);
    }

    const record: ExperimentRecord = {
      experimentId,
      dimension,
      hypothesis,
      status: "running",
      controlVariant: { ...command.controlVariant },
      treatmentVariant: { ...command.treatmentVariant },
      weightOverrides: command.weightOverrides ? { ...command.weightOverrides } : null,
      promptPatch: command.promptPatch ? { ...command.promptPatch } : null,
      winnerVariantId: null,
      appliedTuningVersion: null,
      createdAt: this.now().toISOString(),
      concludedAt: null,
      deduplicated: false,
    };
    await this.repo.saveExperiment(record);
    await this.repo.saveIdempotency(`create:${idempotencyKey}`, record);
    return record;
  }

  async assignSubject(command: AssignSubjectCommand): Promise<ExperimentAssignment> {
    this.assertEnabled();
    const idempotencyKey = assertNonEmptyText(command.idempotencyKey, "idempotencyKey");
    const experimentId = assertNonEmptyText(command.experimentId, "experimentId");
    const subjectId = assertNonEmptyText(command.subjectId, "subjectId");

    const replay = await this.repo.findIdempotency<ExperimentAssignment>(`assign:${idempotencyKey}`);
    if (replay) {
      return { ...replay, deduplicated: true };
    }

    const exp = await this.repo.getExperiment(experimentId);
    if (!exp) {
      throw new SelfOptimisationError(404, "experiment_not_found", `Experiment '${experimentId}' not found`);
    }
    if (exp.status !== "running") {
      throw new SelfOptimisationError(400, "experiment_already_concluded", `Experiment '${experimentId}' already concluded`);
    }

    const priorAssignment = await this.repo.getAssignment(experimentId, subjectId);
    const variantId =
      priorAssignment?.variantId ??
      selectDeterministicVariantId({
        experimentId,
        subjectId,
        controlVariantId: exp.controlVariant.variantId,
        treatmentVariantId: exp.treatmentVariant.variantId,
      });

    const assignment: ExperimentAssignment = {
      experimentId,
      subjectId,
      variantId,
      assignedAt: this.now().toISOString(),
      deduplicated: false,
    };
    if (!priorAssignment) {
      await this.repo.saveAssignment(assignment);
    }

    this.sequence += 1;
    await this.outbox.enqueue(
      buildSelfOptimisationOutboxEvent({
        topic: "experiment.assigned.v1",
        idempotencyKey,
        experimentId,
        offset: this.sequence,
        now: this.now(),
        payload: {
          experimentId,
          dimension: exp.dimension,
          subjectId,
          variantId,
        },
      }),
    );
    await this.repo.saveIdempotency(`assign:${idempotencyKey}`, assignment);
    return assignment;
  }

  async concludeExperiment(command: ConcludeExperimentCommand): Promise<ExperimentRecord> {
    this.assertEnabled();
    const idempotencyKey = assertNonEmptyText(command.idempotencyKey, "idempotencyKey");
    const experimentId = assertNonEmptyText(command.experimentId, "experimentId");
    const winnerVariantId = assertNonEmptyText(command.winnerVariantId, "winnerVariantId");
    const actor = assertNonEmptyText(command.actor, "actor");

    const replay = await this.repo.findIdempotency<ExperimentRecord>(`conclude:${idempotencyKey}`);
    if (replay) {
      return { ...replay, deduplicated: true };
    }

    const exp = await this.repo.getExperiment(experimentId);
    if (!exp) {
      throw new SelfOptimisationError(404, "experiment_not_found", `Experiment '${experimentId}' not found`);
    }
    if (exp.status === "concluded") {
      throw new SelfOptimisationError(400, "experiment_already_concluded", `Experiment '${experimentId}' already concluded`);
    }
    if (
      winnerVariantId !== exp.controlVariant.variantId &&
      winnerVariantId !== exp.treatmentVariant.variantId
    ) {
      throw new SelfOptimisationError(400, "invalid_variant", `Unknown winner variant '${winnerVariantId}'`);
    }
    validateMetricSamples(command.metricsByVariant, winnerVariantId);

    const active = await this.repo.getActiveTuning();
    const nextVersion = active.version + 1;
    const nextPrompts = { ...active.promptTemplates };
    if (exp.promptPatch && winnerVariantId === exp.treatmentVariant.variantId) {
      nextPrompts[exp.promptPatch.templateId] = exp.promptPatch.systemHint;
    }
    const nextWeights =
      winnerVariantId === exp.treatmentVariant.variantId
        ? mergeTrendWeights(active.trendWeights, exp.weightOverrides)
        : { ...active.trendWeights };

    const nowDate = this.now();
    const nextSnapshot: TuningSnapshot = {
      version: nextVersion,
      trendWeights: nextWeights,
      promptTemplates: nextPrompts,
      sourceExperimentId: experimentId,
      restoredFromVersion: null,
      actor,
      reason: `concluded ${experimentId} winner=${winnerVariantId}`,
      createdAt: nowDate.toISOString(),
    };
    await this.repo.saveTuningSnapshot(nextSnapshot);

    const updatedExp: ExperimentRecord = {
      ...exp,
      status: "concluded",
      winnerVariantId,
      appliedTuningVersion: nextVersion,
      concludedAt: nowDate.toISOString(),
      deduplicated: false,
    };
    await this.repo.saveExperiment(updatedExp);

    this.sequence += 1;
    await this.outbox.enqueue(
      buildSelfOptimisationOutboxEvent({
        topic: "experiment.concluded.v1",
        idempotencyKey,
        experimentId,
        offset: this.sequence,
        now: nowDate,
        payload: {
          experimentId,
          dimension: exp.dimension,
          winnerVariantId,
          appliedTuningVersion: nextVersion,
          actor,
        },
      }),
    );
    await this.repo.saveIdempotency(`conclude:${idempotencyKey}`, updatedExp);
    return updatedExp;
  }

  async rollbackTuning(command: RollbackTuningCommand): Promise<TuningSnapshot> {
    this.assertEnabled();
    const idempotencyKey = assertNonEmptyText(command.idempotencyKey, "idempotencyKey");
    const actor = assertNonEmptyText(command.actor, "actor");
    const reason = assertNonEmptyText(command.reason, "reason");

    const replay = await this.repo.findIdempotency<TuningSnapshot>(`rollback:${idempotencyKey}`);
    if (replay) {
      return { ...replay };
    }

    const target = await this.repo.getTuningVersion(command.targetVersion);
    if (!target) {
      throw new SelfOptimisationError(
        404,
        "tuning_version_not_found",
        `Tuning version ${command.targetVersion} not found`,
      );
    }

    const active = await this.repo.getActiveTuning();
    const nextVersion = active.version + 1;
    const restored: TuningSnapshot = {
      version: nextVersion,
      trendWeights: { ...target.trendWeights },
      promptTemplates: { ...target.promptTemplates },
      sourceExperimentId: target.sourceExperimentId,
      restoredFromVersion: target.version,
      actor,
      reason,
      createdAt: this.now().toISOString(),
    };
    await this.repo.saveTuningSnapshot(restored);
    await this.repo.saveIdempotency(`rollback:${idempotencyKey}`, restored);
    return restored;
  }
}
