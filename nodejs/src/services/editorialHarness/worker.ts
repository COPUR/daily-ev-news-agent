import os from "node:os";
import { env } from "../../config/env.js";
import type { EditorialHarnessLeasePort, EditorialHarnessWorkQueuePort } from "./ports.js";
import type { EditorialShadowRunner } from "./shadowRunner.js";

const LEASE_NAME_PATTERN = /^[a-zA-Z0-9:_\-/]{3,180}$/;

export type EditorialHarnessWorkerConfig = {
  enabled: boolean;
  shadowMode: "disabled" | "observe";
  replicaSetRequired: boolean;
  haRequired: boolean;
  capacityApproved: boolean;
  ownerApproved: boolean;
  pollIntervalMs: number;
  leaseName: string;
  leaseTtlMs: number;
  batchSize: number;
  workerId: string;
  healthHost: string;
  healthPort: number;
};

export type EditorialHarnessWorkerCycleStatus = "disabled" | "skipped" | "idle" | "completed";

export type EditorialHarnessWorkerCycleResult = {
  status: EditorialHarnessWorkerCycleStatus;
  processedRuns: number;
  processedPipelineRunIds: string[];
  skippedReason: string | null;
};

export type EditorialHarnessWorkerHealthSnapshot = {
  workerId: string;
  running: boolean;
  ready: boolean;
  cyclesCompleted: number;
  lastCycleStatus: EditorialHarnessWorkerCycleStatus | null;
  lastCycleAt: string | null;
};

export class EditorialHarnessWorkerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EditorialHarnessWorkerConfigError";
  }
}

export function editorialHarnessWorkerRuntimeConfig(): EditorialHarnessWorkerConfig {
  const host = String(process.env.HOSTNAME || os.hostname() || "worker").trim();
  return {
    enabled: env.AI_HARNESS_WORKER_ENABLED,
    shadowMode: env.AI_HARNESS_SHADOW_MODE,
    replicaSetRequired: env.MONGODB_REQUIRE_REPLICA_SET,
    haRequired: env.MONGODB_REQUIRE_HA,
    capacityApproved: env.AI_HARNESS_WORKER_CAPACITY_APPROVED,
    ownerApproved: env.AI_HARNESS_WORKER_OWNER_APPROVED,
    pollIntervalMs: env.AI_HARNESS_WORKER_POLL_INTERVAL_MS,
    leaseName: env.AI_HARNESS_WORKER_LOCK_NAME,
    leaseTtlMs: env.AI_HARNESS_WORKER_LOCK_TTL_MS,
    batchSize: env.AI_HARNESS_WORKER_BATCH_SIZE,
    workerId: `${host}-${process.pid}`,
    healthHost: env.AI_HARNESS_WORKER_HEALTH_HOST,
    healthPort: env.AI_HARNESS_WORKER_HEALTH_PORT,
  };
}

export function validateEditorialHarnessWorkerConfig(config: EditorialHarnessWorkerConfig): void {
  if (!config.enabled) return;

  if (!config.replicaSetRequired) {
    throw new EditorialHarnessWorkerConfigError(
      "Dedicated editorial harness worker requires MONGODB_REQUIRE_REPLICA_SET=true.",
    );
  }
  if (!config.capacityApproved) {
    throw new EditorialHarnessWorkerConfigError(
      "Dedicated editorial harness worker requires AI_HARNESS_WORKER_CAPACITY_APPROVED=true.",
    );
  }
  if (!config.ownerApproved) {
    throw new EditorialHarnessWorkerConfigError(
      "Dedicated editorial harness worker requires AI_HARNESS_WORKER_OWNER_APPROVED=true.",
    );
  }
  if (!Number.isInteger(config.pollIntervalMs) || config.pollIntervalMs < 5_000 || config.pollIntervalMs > 3_600_000) {
    throw new EditorialHarnessWorkerConfigError("AI_HARNESS_WORKER_POLL_INTERVAL_MS must be between 5000 and 3600000.");
  }
  if (!Number.isInteger(config.leaseTtlMs) || config.leaseTtlMs < 30_000 || config.leaseTtlMs > 3_600_000) {
    throw new EditorialHarnessWorkerConfigError("AI_HARNESS_WORKER_LOCK_TTL_MS must be between 30000 and 3600000.");
  }
  if (!Number.isInteger(config.batchSize) || config.batchSize < 1 || config.batchSize > 7) {
    throw new EditorialHarnessWorkerConfigError("AI_HARNESS_WORKER_BATCH_SIZE must be an integer between 1 and 7.");
  }
  if (!LEASE_NAME_PATTERN.test(config.leaseName)) {
    throw new EditorialHarnessWorkerConfigError("AI_HARNESS_WORKER_LOCK_NAME must match /^[a-zA-Z0-9:_\\-/]{3,180}$/.");
  }
  if (!Number.isInteger(config.healthPort) || config.healthPort < 1024 || config.healthPort > 65535) {
    throw new EditorialHarnessWorkerConfigError("AI_HARNESS_WORKER_HEALTH_PORT must be between 1024 and 65535.");
  }
}

export class EditorialHarnessWorker {
  private running = false;
  private ready = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<EditorialHarnessWorkerCycleResult> | null = null;
  private cyclesCompleted = 0;
  private lastCycleStatus: EditorialHarnessWorkerCycleStatus | null = null;
  private lastCycleAt: string | null = null;

  constructor(
    private readonly shadowRunner: Pick<EditorialShadowRunner, "observe">,
    private readonly queue: EditorialHarnessWorkQueuePort,
    private readonly lease: EditorialHarnessLeasePort,
    private readonly config: () => EditorialHarnessWorkerConfig = editorialHarnessWorkerRuntimeConfig,
  ) {}

  async runCycle(): Promise<EditorialHarnessWorkerCycleResult> {
    const activeConfig = this.config();
    if (!activeConfig.enabled || activeConfig.shadowMode !== "observe") {
      return this.recordCycle({
        status: "disabled",
        processedRuns: 0,
        processedPipelineRunIds: [],
        skippedReason: "kill_switch_disabled",
      });
    }

    validateEditorialHarnessWorkerConfig(activeConfig);

    const leased = await this.lease.runWithLease({
      leaseName: activeConfig.leaseName,
      ttlMs: activeConfig.leaseTtlMs,
      ownerId: activeConfig.workerId,
      task: async () => {
        const pending = await this.queue.listPendingObservations(activeConfig.batchSize);
        if (pending.length === 0) {
          return [] as string[];
        }
        const processedIds: string[] = [];
        const seenInCycle = new Set<string>();
        for (const item of pending) {
          const runId = String(item.pipelineRunId || "").trim();
          if (!runId || seenInCycle.has(runId)) continue;
          seenInCycle.add(runId);
          await this.shadowRunner.observe({
            pipelineRunId: runId,
            articles: item.articles,
          });
          processedIds.push(runId);
        }
        return processedIds;
      },
    });

    if (!leased.acquired) {
      return this.recordCycle({
        status: "skipped",
        processedRuns: 0,
        processedPipelineRunIds: [],
        skippedReason: "lease_not_acquired",
      });
    }

    const processedIds = leased.result ?? [];
    if (processedIds.length === 0) {
      return this.recordCycle({
        status: "idle",
        processedRuns: 0,
        processedPipelineRunIds: [],
        skippedReason: "no_pending_observations",
      });
    }

    return this.recordCycle({
      status: "completed",
      processedRuns: processedIds.length,
      processedPipelineRunIds: processedIds,
      skippedReason: null,
    });
  }

  async start(): Promise<void> {
    if (this.running) return;
    const activeConfig = this.config();
    validateEditorialHarnessWorkerConfig(activeConfig);
    this.running = true;
    this.ready = true;
    this.timer = setInterval(() => {
      if (this.inFlight || !this.running) return;
      this.inFlight = this.runCycle().finally(() => {
        this.inFlight = null;
      });
    }, activeConfig.pollIntervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.ready = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight;
      this.inFlight = null;
    }
  }

  getHealthSnapshot(): EditorialHarnessWorkerHealthSnapshot {
    const activeConfig = this.config();
    return {
      workerId: activeConfig.workerId,
      running: this.running,
      ready: this.ready,
      cyclesCompleted: this.cyclesCompleted,
      lastCycleStatus: this.lastCycleStatus,
      lastCycleAt: this.lastCycleAt,
    };
  }

  private recordCycle(result: EditorialHarnessWorkerCycleResult): EditorialHarnessWorkerCycleResult {
    this.cyclesCompleted += 1;
    this.lastCycleStatus = result.status;
    this.lastCycleAt = new Date().toISOString();
    return result;
  }
}
