export type PipelinePreflightStatus = "ready" | "warning" | "blocked";

export interface PipelineActiveRun {
  runId: string;
  trigger: string;
  startedAt: string;
}

export interface PipelinePreflightState {
  checkedAt: string;
  database: {
    reachable: boolean;
    writablePrimary: boolean;
    topology: string;
    detail?: string;
  };
  enabledSourceCount: number;
  activeRuns: PipelineActiveRun[] | null;
  runtime: {
    schedulerRunning: boolean;
    outboxEnabled: boolean;
    outboxDispatcherEnabled: boolean;
    outboxDispatcherStarted: boolean;
    outboxBrokerConnected: boolean;
    outboxDeliveryFailureCount: number;
    llmProvider: string;
    llmModel: string;
    llmConfigured: boolean;
    llmReachable: boolean | null;
    llmDetail: string;
  };
}

export interface PipelinePreflightCheck {
  id: string;
  label: string;
  status: PipelinePreflightStatus;
  required: boolean;
  detail: string;
}

export interface PipelinePreflightResult {
  ready: boolean;
  checkedAt: string;
  checks: PipelinePreflightCheck[];
  blockers: PipelinePreflightCheck[];
  warnings: PipelinePreflightCheck[];
}

function check(
  id: string,
  label: string,
  status: PipelinePreflightStatus,
  required: boolean,
  detail: string,
): PipelinePreflightCheck {
  return { id, label, status, required, detail };
}

function evaluateOutbox(runtime: PipelinePreflightState["runtime"]): PipelinePreflightCheck {
  const dispatcherReady = runtime.outboxEnabled
    && runtime.outboxDispatcherEnabled
    && runtime.outboxDispatcherStarted;

  if (!dispatcherReady) {
    return check(
      "eventing.outbox_dispatcher",
      "Outbox dispatcher",
      "warning",
      false,
      "Outbox dispatch is not fully running; accepted events remain recoverable in MongoDB.",
    );
  }
  if (!runtime.outboxBrokerConnected) {
    return check(
      "eventing.outbox_dispatcher",
      "Outbox dispatcher",
      "warning",
      false,
      "Outbox dispatcher is running but no broker connection is established; events remain recoverable in MongoDB.",
    );
  }
  if (runtime.outboxDeliveryFailureCount < 0) {
    return check(
      "eventing.outbox_dispatcher",
      "Outbox dispatcher",
      "warning",
      false,
      "Outbox delivery failures could not be inspected; accepted events remain recoverable in MongoDB.",
    );
  }
  if (runtime.outboxDeliveryFailureCount > 0) {
    return check(
      "eventing.outbox_dispatcher",
      "Outbox dispatcher",
      "warning",
      false,
      `${runtime.outboxDeliveryFailureCount} failed/dead outbox event(s) await retry or operator review.`,
    );
  }
  return check(
    "eventing.outbox_dispatcher",
    "Outbox dispatcher",
    "ready",
    false,
    "Transactional outbox dispatcher and broker connection are running.",
  );
}

export function evaluatePipelinePreflight(state: PipelinePreflightState): PipelinePreflightResult {
  const checks: PipelinePreflightCheck[] = [];

  checks.push(
    !state.database.reachable
      ? check("database.mongodb", "MongoDB authority", "blocked", true, state.database.detail || "MongoDB probe failed.")
      : !state.database.writablePrimary
        ? check("database.mongodb", "MongoDB authority", "blocked", true, `${state.database.topology} endpoint is not writable.`)
        : check("database.mongodb", "MongoDB authority", "ready", true, `${state.database.topology} writable endpoint is reachable.`),
  );

  checks.push(
    state.enabledSourceCount < 0
      ? check("sources.enabled", "Enabled sources", "blocked", true, "Source inventory could not be read.")
      : state.enabledSourceCount === 0
        ? check("sources.enabled", "Enabled sources", "blocked", true, "No enabled scraper or RSS source is configured.")
        : check("sources.enabled", "Enabled sources", "ready", true, `${state.enabledSourceCount} enabled source(s) are available.`),
  );

  const activeRunDetail = state.activeRuns?.slice(0, 5)
    .map((run) => `${run.runId} (${run.trigger}, ${run.startedAt})`).join(", ");
  checks.push(
    state.activeRuns == null
      ? check("pipeline.active_run", "Active pipeline lease", "blocked", true, "Active pipeline state could not be read.")
      : state.activeRuns.length > 0
        ? check("pipeline.active_run", "Active pipeline lease", "blocked", true, `Wait for active run(s): ${activeRunDetail}`)
        : check("pipeline.active_run", "Active pipeline lease", "ready", true, "No conflicting pipeline run is active."),
  );

  checks.push(
    state.runtime.schedulerRunning
      ? check("runtime.scheduler", "Scheduler", "ready", false, "Scheduler is running.")
      : check("runtime.scheduler", "Scheduler", "warning", false, "Scheduler is not running; this manual run can continue."),
  );

  checks.push(evaluateOutbox(state.runtime));

  const provider = state.runtime.llmProvider || "none";
  const llmDetail = state.runtime.llmDetail || `${provider} readiness is unknown.`;
  checks.push(
    provider === "none"
      ? check("llm.active_provider", "Active LLM", "warning", false, "No active LLM; deterministic editorial fallback will be used.")
      : !state.runtime.llmConfigured
        ? check("llm.active_provider", "Active LLM", "warning", false, `${provider} is selected but is not fully configured; deterministic fallback will be used.`)
        : state.runtime.llmReachable === false
          ? check("llm.active_provider", "Active LLM", "warning", false, `${llmDetail}; deterministic fallback remains available.`)
          : check("llm.active_provider", "Active LLM", "ready", false, llmDetail),
  );

  const blockers = checks.filter((item) => item.status === "blocked");
  return {
    ready: blockers.length === 0,
    checkedAt: state.checkedAt,
    checks,
    blockers,
    warnings: checks.filter((item) => item.status === "warning"),
  };
}
