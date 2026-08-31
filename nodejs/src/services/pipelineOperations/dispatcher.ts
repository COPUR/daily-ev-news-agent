import os from "node:os";
import type {
  PipelineExecutionPort,
  PipelineOperationsDispatchRepositoryPort,
} from "./ports.js";

export type PipelineOperationsDispatcherOptions = {
  enabled?: boolean;
  consumerId?: string;
  pollIntervalMs?: number;
  claimTtlMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  maxAttempts?: number;
  onResult?: (result: PipelineOperationsDispatchResult) => void;
  onError?: () => void;
};

export type PipelineOperationsDispatchResult = {
  skipped: boolean;
  reason: "ok" | "disabled" | "idle";
  recovered: number;
  reconciled: number;
  claimed: number;
  started: number;
  failed: number;
};

function integer(raw: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.floor(parsed))) : fallback;
}

function retryDelay(attempt: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, Math.min(attempt - 1, 20)));
}

export class PipelineOperationsDispatcher {
  private readonly options: Required<PipelineOperationsDispatcherOptions>;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly repository: PipelineOperationsDispatchRepositoryPort,
    private readonly execution: PipelineExecutionPort,
    options: PipelineOperationsDispatcherOptions = {},
    private readonly now: () => Date = () => new Date(),
  ) {
    this.options = {
      enabled: options.enabled ?? true,
      consumerId: String(options.consumerId || `${os.hostname()}:${process.pid}:pipeline-operations`),
      pollIntervalMs: integer(options.pollIntervalMs, 2_000, 100, 60_000),
      claimTtlMs: integer(options.claimTtlMs, 60_000, 1_000, 60 * 60_000),
      retryBaseMs: integer(options.retryBaseMs, 2_000, 100, 60_000),
      retryMaxMs: integer(options.retryMaxMs, 60_000, 1_000, 60 * 60_000),
      maxAttempts: integer(options.maxAttempts, 3, 1, 20),
      onResult: options.onResult ?? (() => undefined),
      onError: options.onError ?? (() => undefined),
    };
  }

  private observed(result: PipelineOperationsDispatchResult): PipelineOperationsDispatchResult {
    try {
      this.options.onResult(result);
    } catch {
      // Telemetry is best effort and cannot change command execution.
    }
    return result;
  }

  getStatus() {
    return {
      enabled: this.options.enabled,
      running: this.running,
      consumerId: this.options.consumerId,
      pollIntervalMs: this.options.pollIntervalMs,
    };
  }

  async dispatchOnce(): Promise<PipelineOperationsDispatchResult> {
    if (!this.options.enabled) {
      return this.observed({ skipped: true, reason: "disabled", recovered: 0, reconciled: 0, claimed: 0, started: 0, failed: 0 });
    }
    const now = this.now();
    const recovered = await this.repository.recoverStaleClaims({
      now: now.toISOString(),
      claimTtlMs: this.options.claimTtlMs,
    });
    const reconciled = await this.repository.reconcileRuns(now.toISOString());
    const command = await this.repository.claimNext({
      consumerId: this.options.consumerId,
      now: now.toISOString(),
    });
    if (!command) {
      return this.observed({ skipped: true, reason: "idle", recovered, reconciled, claimed: 0, started: 0, failed: 0 });
    }

    let runStarted = false;
    try {
      await this.execution.startRun({ runId: command.runId, sourceIds: command.sourceIds });
      runStarted = true;
      await this.repository.markRunning({
        commandId: command.commandId,
        consumerId: this.options.consumerId,
        occurredAt: this.now().toISOString(),
      });
      return this.observed({ skipped: false, reason: "ok", recovered, reconciled, claimed: 1, started: 1, failed: 0 });
    } catch {
      // Once the stable run ID exists, repository reconciliation owns recovery.
      // Re-queuing here could execute the same accepted command twice.
      if (runStarted) {
        return this.observed({ skipped: false, reason: "ok", recovered, reconciled, claimed: 1, started: 1, failed: 1 });
      }
      const terminal = command.dispatchAttempts >= this.options.maxAttempts;
      const failedAt = this.now();
      await this.repository.markDispatchFailed({
        commandId: command.commandId,
        consumerId: this.options.consumerId,
        occurredAt: failedAt.toISOString(),
        retryAt: new Date(failedAt.getTime() + retryDelay(
          command.dispatchAttempts,
          this.options.retryBaseMs,
          this.options.retryMaxMs,
        )).toISOString(),
        terminal,
        failureCode: terminal ? "pipeline_dispatch_attempts_exhausted" : "pipeline_dispatch_failed",
      });
      return this.observed({ skipped: false, reason: "ok", recovered, reconciled, claimed: 1, started: 0, failed: 1 });
    }
  }

  start(): void {
    if (!this.options.enabled || this.timer) return;
    this.running = true;
    const cycle = async () => {
      if (!this.running) return;
      try {
        await this.dispatchOnce();
      } catch {
        try {
          this.options.onError();
        } catch {
          // Observability must not stop the recovery loop.
        }
      } finally {
        if (this.running) this.timer = setTimeout(cycle, this.options.pollIntervalMs);
      }
    };
    this.timer = setTimeout(cycle, 0);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
