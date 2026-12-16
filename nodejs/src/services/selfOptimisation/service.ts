import { env } from "../../config/env.js";
import {
  SelfOptimisationError,
  assertNonEmptyText,
  buildSelfOptimisationOutboxEvent,
  cloneSafePromptTemplates,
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
  SelfOptimisationTelemetryEvent,
  TuningSnapshot,
} from "./types.js";

const MAX_REASON_LENGTH = 512;

export function parseSelfOptimisationEnabled(
  optionsEnabled?: boolean,
  source: Record<string, string | undefined> = process.env,
): boolean {
  if (optionsEnabled !== undefined) return Boolean(optionsEnabled);
  if (Object.prototype.hasOwnProperty.call(source, "SELF_OPTIMISATION_ENABLED")) {
    return String(source.SELF_OPTIMISATION_ENABLED ?? "").trim().toLowerCase() === "true";
  }
  return env.SELF_OPTIMISATION_ENABLED;
}

/**
 * Orchestrates idempotent A/B experiments (topics, titles, thumbnails, posting_time),
 * CloudEvents outbox emission (`experiment.assigned.v1`, `experiment.concluded.v1`),
 * and reversible versioned trend weight & prompt feedback behind a kill-switch flag.
 */
export class SelfOptimisationService {
  private sequence = 0;
  private readonly enabled: boolean;
  private readonly telemetry?: (event: SelfOptimisationTelemetryEvent) => void;

  constructor(
    private readonly repo: SelfOptimisationRepositoryPort,
    private readonly outbox: SelfOptimisationOutboxPort,
    private readonly now: () => Date = () => new Date(),
    options: {
      enabled?: boolean;
      telemetry?: (event: SelfOptimisationTelemetryEvent) => void;
    } = {},
  ) {
    this.enabled = parseSelfOptimisationEnabled(options.enabled);
    this.telemetry = options.telemetry;
  }

  private emitTelemetry(event: SelfOptimisationTelemetryEvent): void {
    this.telemetry?.(event);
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
    const startMs = Date.now();
    try {
      this.assertEnabled();
      const {
        idempotencyKey,
        experimentId,
        dimension,
        hypothesis,
        controlVariant,
        treatmentVariant,
        weightOverrides,
        promptPatch,
      } = validateCreateExperimentCommand(command);
      const existing = await this.repo.findIdempotency<ExperimentRecord>(`create:${idempotencyKey}`);
      if (existing) {
        this.emitTelemetry({ op: "createExperiment", durationMs: Date.now() - startMs, ioReads: 1, ioWrites: 0, ok: true, errorCode: null });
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
        controlVariant,
        treatmentVariant,
        weightOverrides,
        promptPatch,
        winnerVariantId: null,
        appliedTuningVersion: null,
        createdAt: this.now().toISOString(),
        concludedAt: null,
        deduplicated: false,
      };
      await this.repo.saveExperiment(record);
      await this.repo.saveIdempotency(`create:${idempotencyKey}`, record);
      this.emitTelemetry({ op: "createExperiment", durationMs: Date.now() - startMs, ioReads: 2, ioWrites: 2, ok: true, errorCode: null });
      return record;
    } catch (error) {
      const code = error instanceof SelfOptimisationError ? error.code : "unexpected_error";
      this.emitTelemetry({ op: "createExperiment", durationMs: Date.now() - startMs, ioReads: 0, ioWrites: 0, ok: false, errorCode: code });
      throw error;
    }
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
    const nextPrompts =
      exp.promptPatch && winnerVariantId === exp.treatmentVariant.variantId
        ? cloneSafePromptTemplates(active.promptTemplates, exp.promptPatch)
        : cloneSafePromptTemplates(active.promptTemplates);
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
    const reason = assertNonEmptyText(command.reason, "reason", MAX_REASON_LENGTH);
    if (!Number.isInteger(command.targetVersion) || command.targetVersion < 1) {
      throw new SelfOptimisationError(400, "invalid_experiment", "targetVersion must be a positive integer");
    }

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
