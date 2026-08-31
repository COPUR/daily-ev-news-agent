import { env } from "../../config/env.js";
import { RunTrigger } from "../../domain/persistence.js";
import { MongoPipelineOperationsRepository } from "../../infrastructure/mongodb/pipelineOperationsRepository.js";
import { observePipelineOperationsDispatch } from "../../infrastructure/observability/metrics.js";
import { runPipelineWithAcceptance } from "../pipeline.js";
import { runWithRuntimeLease } from "../runtimeLease.js";
import { PipelineOperationsDispatcher } from "./dispatcher.js";

const repository = new MongoPipelineOperationsRepository();
let dispatcher: PipelineOperationsDispatcher | null = null;

export function getPipelineOperationsRepository(): MongoPipelineOperationsRepository {
  return repository;
}

export function getPipelineOperationsDispatcher(observers: { onError?: () => void } = {}): PipelineOperationsDispatcher {
  if (!dispatcher) {
    dispatcher = new PipelineOperationsDispatcher(repository, {
      async startRun(input) {
        let resolveAccepted!: () => void;
        let rejectAccepted!: (error: unknown) => void;
        let settled = false;
        const accepted = new Promise<void>((resolve, reject) => {
          resolveAccepted = () => { settled = true; resolve(); };
          rejectAccepted = (error) => { settled = true; reject(error); };
        });
        void runWithRuntimeLease({
          leaseName: env.NEWS_SOURCE_WORKER_LOCK_NAME,
          ttlMs: env.NEWS_SOURCE_WORKER_LOCK_TTL_MS,
          enabled: env.NEWS_SOURCE_WORKER_LOCK_ENABLED,
          task: () => runPipelineWithAcceptance({
            runId: input.runId,
            sourceIds: input.sourceIds,
            trigger: RunTrigger.manual,
            respectPolling: false,
            skipPublishing: true,
          }, resolveAccepted),
        }).then((result) => {
          if (!result.acquired && !settled) rejectAccepted(new Error("pipeline_runtime_lease_unavailable"));
        }).catch((error) => {
          if (!settled) rejectAccepted(error);
        });
        await accepted;
      },
    }, {
      enabled: env.EVENT_OUTBOX_ENABLED && env.PIPELINE_OPERATIONS_DISPATCHER_ENABLED,
      consumerId: env.PIPELINE_OPERATIONS_CONSUMER_ID || "local:pipeline-operations",
      pollIntervalMs: env.PIPELINE_OPERATIONS_POLL_INTERVAL_MS,
      claimTtlMs: env.PIPELINE_OPERATIONS_CLAIM_TTL_MS,
      retryBaseMs: env.PIPELINE_OPERATIONS_RETRY_BASE_MS,
      retryMaxMs: env.PIPELINE_OPERATIONS_RETRY_MAX_MS,
      maxAttempts: env.PIPELINE_OPERATIONS_MAX_ATTEMPTS,
      onResult: observePipelineOperationsDispatch,
      onError: observers.onError,
    });
  }
  return dispatcher;
}

export function startPipelineOperationsDispatcher(observers: { onError?: () => void } = {}) {
  const instance = getPipelineOperationsDispatcher(observers);
  instance.start();
  return instance.getStatus();
}

export async function stopPipelineOperationsDispatcher(): Promise<void> {
  await dispatcher?.stop();
}
