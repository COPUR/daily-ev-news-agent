import {
  assertValidPlatform,
  buildSubdomainLearningOutboxEvent,
  computeProposedDeltas,
  createSeedSnapshot,
  filterAnomalousEngagementSamples,
  SubdomainLearningError,
} from "./domain.js";
import type {
  SubdomainLearningOutboxPort,
  SubdomainLearningRepositoryPort,
} from "./ports.js";
import type {
  LearningLoopRunResult,
  LearningPlatform,
  RollbackWeightsCommand,
  RunLearningLoopCommand,
  SubdomainWeightSnapshot,
} from "./types.js";

export function parseSubdomainLearningEnabled(
  optionsEnabled?: boolean,
  source: Record<string, string | undefined> = process.env,
): boolean {
  if (optionsEnabled !== undefined) return Boolean(optionsEnabled);
  if (Object.prototype.hasOwnProperty.call(source, "SUBDOMAIN_LEARNING_ENABLED")) {
    return String(source.SUBDOMAIN_LEARNING_ENABLED ?? "").trim().toLowerCase() !== "false";
  }
  return true;
}

/**
 * Orchestrates idempotent per-subdomain engagement weight learning, bounded updates,
 * dry-run previews, immutable version history with rollback, and DEN-S2 active weight reads.
 */
export class SubdomainLearningService {
  private readonly enabled: boolean;

  constructor(
    private readonly repo: SubdomainLearningRepositoryPort,
    private readonly outbox: SubdomainLearningOutboxPort,
    private readonly options: {
      enabled?: boolean;
      now?: () => Date;
      envSource?: Record<string, string | undefined>;
    } = {},
  ) {
    this.enabled = parseSubdomainLearningEnabled(options.enabled, options.envSource);
  }

  private currentDate(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new SubdomainLearningError("SubdomainLearningService is disabled by kill-switch.");
    }
  }

  private async getCurrentOrSeed(platform: LearningPlatform): Promise<{
    snapshot: SubdomainWeightSnapshot;
    persisted: boolean;
  }> {
    const existing = await this.repo.getLatestVersion(platform);
    if (existing) return { snapshot: existing, persisted: true };
    return { snapshot: createSeedSnapshot(platform, this.currentDate()), persisted: false };
  }

  async getActiveWeights(platform: LearningPlatform): Promise<SubdomainWeightSnapshot> {
    const normalized = assertValidPlatform(platform);
    const { snapshot } = await this.getCurrentOrSeed(normalized);
    return snapshot;
  }

  async readWeightsForCherryPick(platform: LearningPlatform): Promise<Record<string, number>> {
    const snapshot = await this.getActiveWeights(platform);
    return { ...snapshot.weights };
  }

  async listWeightHistory(platform: LearningPlatform): Promise<SubdomainWeightSnapshot[]> {
    const normalized = assertValidPlatform(platform);
    const list = await this.repo.listVersions(normalized);
    if (list.length > 0) return list;
    return [createSeedSnapshot(normalized, this.currentDate())];
  }

  async runLearningLoop(command: RunLearningLoopCommand): Promise<LearningLoopRunResult> {
    this.assertEnabled();
    const runId = String(command.runId ?? "").trim();
    const idempotencyKey = String(command.idempotencyKey ?? "").trim();
    if (!runId || !idempotencyKey) {
      throw new SubdomainLearningError("runId and idempotencyKey must be non-empty.");
    }
    const platform = assertValidPlatform(command.platform);

    const existing = await this.repo.findRunByIdempotencyKey(idempotencyKey);
    if (existing) {
      return existing;
    }

    const { snapshot: active, persisted } = await this.getCurrentOrSeed(platform);
    const now = this.currentDate();
    const { accepted, quarantined } = filterAnomalousEngagementSamples(command.samples, {
      runId,
      platform,
      now,
    });

    if (quarantined.length > 0) {
      await this.repo.saveQuarantinedSamples(quarantined);
      await this.outbox.append(
        buildSubdomainLearningOutboxEvent(
          "news.subdomain.metrics_quarantined.v1",
          `${platform}:${runId}`,
          {
            runId,
            platform,
            quarantinedCount: quarantined.length,
            subdomains: quarantined.map((q) => q.subdomain),
            reason: quarantined[0].reason,
            retainedVersion: active.version,
          },
          now,
        ),
      );
    }

    if (accepted.length === 0 && quarantined.length > 0) {
      const result: LearningLoopRunResult = {
        runId,
        idempotencyKey,
        platform,
        dryRun: command.dryRun ?? true,
        applied: false,
        deltas: [],
        quarantinedSamples: quarantined,
        snapshot: active,
        createdAt: now.toISOString(),
      };
      await this.repo.saveRunResult(result);
      return result;
    }

    const { deltas, nextWeights } = computeProposedDeltas(
      active.weights,
      platform,
      accepted,
    );
    const dryRun = command.dryRun ?? true;

    if (dryRun) {
      const previewSnapshot: SubdomainWeightSnapshot = {
        ...active,
        weights: nextWeights,
        reason: "dry_run_preview",
        sourceRunId: runId,
      };
      const result: LearningLoopRunResult = {
        runId,
        idempotencyKey,
        platform,
        dryRun: true,
        applied: false,
        deltas,
        quarantinedSamples: quarantined,
        snapshot: previewSnapshot,
        createdAt: now.toISOString(),
      };
      await this.repo.saveRunResult(result);
      await this.outbox.append(
        buildSubdomainLearningOutboxEvent(
          "den.learning.weights.proposed.v1",
          `${platform}:${runId}`,
          {
            runId,
            platform,
            baseVersion: active.version,
            deltaCount: deltas.length,
            dryRun: true,
          },
          now,
        ),
      );
      return result;
    }

    if (!persisted) {
      await this.repo.saveVersion(active);
    }

    const nextSnapshot: SubdomainWeightSnapshot = {
      platform,
      version: active.version + 1,
      weights: nextWeights,
      reason: "learning_loop_applied",
      sourceRunId: runId,
      rolledBackFromVersion: null,
      createdAt: now.toISOString(),
    };
    await this.repo.saveVersion(nextSnapshot);

    const result: LearningLoopRunResult = {
      runId,
      idempotencyKey,
      platform,
      dryRun: false,
      applied: true,
      deltas,
      quarantinedSamples: quarantined,
      snapshot: nextSnapshot,
      createdAt: now.toISOString(),
    };
    await this.repo.saveRunResult(result);
    await this.outbox.append(
      buildSubdomainLearningOutboxEvent(
        "den.learning.weights.applied.v1",
        `${platform}:v${nextSnapshot.version}`,
        {
          runId,
          platform,
          version: nextSnapshot.version,
          deltaCount: deltas.length,
        },
        now,
      ),
    );
    return result;
  }

  async rollbackWeights(command: RollbackWeightsCommand): Promise<SubdomainWeightSnapshot> {
    this.assertEnabled();
    const idempotencyKey = String(command.idempotencyKey ?? "").trim();
    const reason = String(command.reason ?? "").trim();
    if (!idempotencyKey || !reason) {
      throw new SubdomainLearningError("idempotencyKey and reason must be non-empty.");
    }
    const platform = assertValidPlatform(command.platform);

    const existing = await this.repo.findRollbackByIdempotencyKey(idempotencyKey);
    if (existing) {
      return existing;
    }

    const { snapshot: latest, persisted } = await this.getCurrentOrSeed(platform);
    if (!persisted) {
      await this.repo.saveVersion(latest);
    }
    const target = await this.repo.getVersion(platform, command.targetVersion);
    if (!target) {
      throw new SubdomainLearningError(
        `Target version ${command.targetVersion} not found for platform '${platform}'.`,
      );
    }

    const now = this.currentDate();
    const rolledBack: SubdomainWeightSnapshot = {
      platform,
      version: latest.version + 1,
      weights: { ...target.weights },
      reason,
      sourceRunId: `rollback-v${latest.version}-to-v${target.version}`,
      rolledBackFromVersion: latest.version,
      createdAt: now.toISOString(),
    };
    await this.repo.saveVersion(rolledBack);
    await this.repo.saveRollbackResult(idempotencyKey, rolledBack);
    await this.outbox.append(
      buildSubdomainLearningOutboxEvent(
        "den.learning.weights.rolled_back.v1",
        `${platform}:v${rolledBack.version}`,
        {
          platform,
          version: rolledBack.version,
          targetVersion: target.version,
          rolledBackFromVersion: latest.version,
          reason,
        },
        now,
      ),
    );
    return rolledBack;
  }
}
