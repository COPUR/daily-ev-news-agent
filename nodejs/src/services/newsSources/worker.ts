import { RunTrigger } from "../../domain/persistence.js";
import { env } from "../../config/env.js";
import { runPipeline } from "../pipeline.js";
import { runWithRuntimeLease } from "../runtimeLease.js";

export async function runConfiguredNewsSourceWorkerCycle() {
  const leased = await runWithRuntimeLease({
    leaseName: env.NEWS_SOURCE_WORKER_LOCK_NAME,
    ttlMs: env.NEWS_SOURCE_WORKER_LOCK_TTL_MS,
    enabled: env.NEWS_SOURCE_WORKER_LOCK_ENABLED,
    task: () => runPipeline({
      trigger: RunTrigger.scheduled,
      respectPolling: true,
      skipPublishing: true,
    }),
  });

  if (!leased.acquired || !leased.result) {
    return { skipped: true, reason: "lease_not_acquired", leaseName: leased.leaseName };
  }
  return {
    skipped: false,
    reason: null,
    leaseName: leased.leaseName,
    runId: leased.result.runId,
    outcome: leased.result,
  };
}
