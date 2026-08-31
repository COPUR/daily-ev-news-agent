import { Router, type NextFunction, type Request, type Response } from "express";
import {
  Counter,
  Gauge,
  Histogram,
} from "prom-client";
import { metricsRegistry as registry } from "./metricsRegistry.js";

const applicationUp = new Gauge({
  name: "daily_ev_news_application_up",
  help: "Whether the Daily EV News application process is running.",
  registers: [registry],
});

const httpRequests = new Counter({
  name: "daily_ev_news_http_requests_total",
  help: "Total HTTP requests completed by method, route template, and status code.",
  labelNames: ["method", "route", "status_code"] as const,
  registers: [registry],
});

const httpDuration = new Histogram({
  name: "daily_ev_news_http_request_duration_seconds",
  help: "HTTP request latency in seconds by method and normalized route template.",
  labelNames: ["method", "route"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [registry],
});

const httpInFlight = new Gauge({
  name: "daily_ev_news_http_requests_in_flight",
  help: "Current in-flight HTTP requests.",
  registers: [registry],
});

const pipelineRuns = new Counter({
  name: "daily_ev_news_pipeline_runs_total",
  help: "Completed pipeline runs by bounded status and trigger.",
  labelNames: ["status", "trigger"] as const,
  registers: [registry],
});

const pipelineRunDuration = new Histogram({
  name: "daily_ev_news_pipeline_run_duration_seconds",
  help: "End-to-end pipeline run duration in seconds by bounded status and trigger.",
  labelNames: ["status", "trigger"] as const,
  buckets: [1, 5, 15, 30, 60, 120, 180, 300, 600, 900],
  registers: [registry],
});

const pipelineItems = new Counter({
  name: "daily_ev_news_pipeline_items_total",
  help: "Pipeline item outcomes accumulated by bounded kind.",
  labelNames: ["kind"] as const,
  registers: [registry],
});

const pipelineLastRunItems = new Gauge({
  name: "daily_ev_news_pipeline_last_run_items",
  help: "Item outcome counts from the latest completed pipeline run with business activity.",
  labelNames: ["kind"] as const,
  registers: [registry],
});

const pipelineLastCompletedAt = new Gauge({
  name: "daily_ev_news_pipeline_last_completed_timestamp_seconds",
  help: "Unix timestamp of the latest completed pipeline run by bounded status.",
  labelNames: ["status"] as const,
  registers: [registry],
});

const pipelineStageExecutions = new Counter({
  name: "daily_ev_news_pipeline_stage_executions_total",
  help: "Pipeline stage executions by bounded stage and outcome.",
  labelNames: ["stage", "outcome"] as const,
  registers: [registry],
});

const pipelineStageDuration = new Histogram({
  name: "daily_ev_news_pipeline_stage_duration_seconds",
  help: "Pipeline stage duration in seconds by bounded stage and outcome.",
  labelNames: ["stage", "outcome"] as const,
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300],
  registers: [registry],
});

const pipelineOperationsDispatchCycles = new Counter({
  name: "daily_ev_news_pipeline_operations_dispatch_cycles_total",
  help: "Governed pipeline command dispatcher cycles by bounded result.",
  labelNames: ["result"] as const,
  registers: [registry],
});

const pipelineOperationsDispatchActions = new Counter({
  name: "daily_ev_news_pipeline_operations_dispatch_actions_total",
  help: "Governed pipeline command dispatcher actions by bounded kind.",
  labelNames: ["kind"] as const,
  registers: [registry],
});

const sourceAttempts = new Counter({
  name: "daily_ev_news_source_attempts_total",
  help: "Source connector attempts by bounded source type and outcome.",
  labelNames: ["source_type", "outcome"] as const,
  registers: [registry],
});

const sourceDuration = new Histogram({
  name: "daily_ev_news_source_duration_seconds",
  help: "Source connector duration in seconds by bounded source type and outcome.",
  labelNames: ["source_type", "outcome"] as const,
  buckets: [0.1, 0.5, 1, 2.5, 5, 10, 20, 30, 60, 120, 180, 300],
  registers: [registry],
});

const sourceItems = new Counter({
  name: "daily_ev_news_source_items_total",
  help: "Source ingestion funnel outcomes accumulated by bounded kind.",
  labelNames: ["kind"] as const,
  registers: [registry],
});

const sourceLastRunItems = new Gauge({
  name: "daily_ev_news_source_last_run_items",
  help: "Source ingestion funnel counts from the latest completed run with a connector attempt.",
  labelNames: ["kind"] as const,
  registers: [registry],
});

const sourceLastRunAttempts = new Gauge({
  name: "daily_ev_news_source_last_run_attempts",
  help: "Source attempt outcomes from the latest completed run with a connector attempt.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

const editorialOutputs = new Counter({
  name: "daily_ev_news_editorial_outputs_total",
  help: "Editorial output outcomes by bounded result and language.",
  labelNames: ["result", "language"] as const,
  registers: [registry],
});

const PIPELINE_ITEM_KINDS = ["ingested", "normalized", "duplicates", "selected", "errors"] as const;
const SOURCE_ITEM_KINDS = ["fetched", "ingested", "signal_accepted", "signal_rejected", "out_of_range", "missing_published_at"] as const;
const SOURCE_OUTCOMES = ["success", "partial", "failed", "skipped", "unknown"] as const;

function boundedLabel(value: unknown, allowed: readonly string[], fallback = "unknown"): string {
  const normalized = String(value ?? "").trim().toLowerCase();
  return allowed.includes(normalized) ? normalized : fallback;
}

function nonNegative(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

export type PipelineStageMetric = "ingestion" | "normalization" | "enrichment" | "dedup" | "post_generation";

export function observePipelineOperationsDispatch(args: {
  reason: unknown;
  recovered: unknown;
  reconciled: unknown;
  claimed: unknown;
  started: unknown;
  failed: unknown;
}): void {
  const result = boundedLabel(args.reason, ["ok", "disabled", "idle"]);
  pipelineOperationsDispatchCycles.inc({ result });
  for (const [kind, raw] of Object.entries({
    recovered: args.recovered,
    reconciled: args.reconciled,
    claimed: args.claimed,
    started: args.started,
    failed: args.failed,
  })) {
    const value = nonNegative(raw);
    if (value > 0) pipelineOperationsDispatchActions.inc({ kind }, value);
  }
}

export function observePipelineStage(args: {
  stage: unknown;
  outcome: unknown;
  durationMs?: unknown;
}): void {
  const stage = boundedLabel(args.stage, ["ingestion", "normalization", "enrichment", "dedup", "post_generation"]);
  const outcome = boundedLabel(args.outcome, ["success", "failed", "skipped"]);
  pipelineStageExecutions.inc({ stage, outcome });
  pipelineStageDuration.observe({ stage, outcome }, nonNegative(args.durationMs) / 1000);
}

export function observePipelineRun(args: {
  status: unknown;
  trigger: unknown;
  durationMs: unknown;
  itemsIngested: unknown;
  itemsNormalized: unknown;
  duplicatesCount: unknown;
  selectedCount: unknown;
  errorsCount: unknown;
  outputLanguage: unknown;
  editorialResult: unknown;
  sources: Array<Record<string, unknown>>;
}): void {
  const status = boundedLabel(args.status, ["success", "partial", "failed"]);
  const trigger = boundedLabel(args.trigger, ["manual", "scheduled", "api"]);
  const language = boundedLabel(args.outputLanguage, ["en", "tr"]);
  const editorialResult = boundedLabel(args.editorialResult, ["generated", "reused", "none", "skipped"]);
  const runItems: Record<(typeof PIPELINE_ITEM_KINDS)[number], number> = {
    ingested: nonNegative(args.itemsIngested),
    normalized: nonNegative(args.itemsNormalized),
    duplicates: nonNegative(args.duplicatesCount),
    selected: nonNegative(args.selectedCount),
    errors: nonNegative(args.errorsCount),
  };

  pipelineRuns.inc({ status, trigger });
  pipelineRunDuration.observe({ status, trigger }, nonNegative(args.durationMs) / 1000);
  pipelineLastCompletedAt.set({ status }, Date.now() / 1000);
  const hasBusinessActivity = editorialResult !== "skipped"
    || PIPELINE_ITEM_KINDS.some((kind) => runItems[kind] > 0);
  for (const kind of PIPELINE_ITEM_KINDS) {
    if (hasBusinessActivity) pipelineLastRunItems.set({ kind }, runItems[kind]);
    if (runItems[kind] > 0) pipelineItems.inc({ kind }, runItems[kind]);
  }
  editorialOutputs.inc({ result: editorialResult, language });

  const sourceTotals = Object.fromEntries(SOURCE_ITEM_KINDS.map((kind) => [kind, 0])) as Record<(typeof SOURCE_ITEM_KINDS)[number], number>;
  const outcomeTotals = Object.fromEntries(SOURCE_OUTCOMES.map((outcome) => [outcome, 0])) as Record<(typeof SOURCE_OUTCOMES)[number], number>;
  let attemptedSourceCount = 0;
  for (const source of args.sources ?? []) {
    const sourceType = boundedLabel(source.sourceType, ["rss", "scrape", "x", "grok"], "other");
    const rawOutcome = source.skipped === true ? "skipped" : source.outcome;
    const outcome = boundedLabel(rawOutcome, SOURCE_OUTCOMES) as (typeof SOURCE_OUTCOMES)[number];
    if (source.skipped !== true) attemptedSourceCount += 1;
    sourceAttempts.inc({ source_type: sourceType, outcome });
    sourceDuration.observe({ source_type: sourceType, outcome }, nonNegative(source.durationMs) / 1000);
    outcomeTotals[outcome] += 1;
    sourceTotals.fetched += nonNegative(source.fetched);
    sourceTotals.ingested += nonNegative(source.ingested);
    sourceTotals.signal_accepted += nonNegative(source.signalAcceptedCount);
    sourceTotals.signal_rejected += nonNegative(source.signalRejectedCount);
    sourceTotals.out_of_range += nonNegative(source.skippedOutOfRange);
    sourceTotals.missing_published_at += nonNegative(source.skippedMissingPublishedAt);
  }
  for (const kind of SOURCE_ITEM_KINDS) {
    if (attemptedSourceCount > 0) sourceLastRunItems.set({ kind }, sourceTotals[kind]);
    if (sourceTotals[kind] > 0) sourceItems.inc({ kind }, sourceTotals[kind]);
  }
  for (const outcome of SOURCE_OUTCOMES) {
    if (attemptedSourceCount > 0) sourceLastRunAttempts.set({ outcome }, outcomeTotals[outcome]);
  }
}

applicationUp.set(1);

export function normalizedRoute(request: Request): string {
  const routePath = request.route?.path;
  if (typeof routePath !== "string" || !routePath.startsWith("/")) return "unmatched";
  const baseUrl = String(request.baseUrl || "");
  const combined = `${baseUrl}${routePath}`.replace(/\/+/g, "/");
  return combined.length <= 180 ? combined : "oversized_route_template";
}

export function observeHttpRequest(request: Request, reply: Response, next: NextFunction): void {
  const path = String(request.originalUrl || request.url || "").split("?")[0];
  if (path === "/metrics" || path === "/api/metrics") {
    next();
    return;
  }

  const startedAt = process.hrtime.bigint();
  httpInFlight.inc();
  let completed = false;

  const complete = () => {
    if (completed) return;
    completed = true;
    const elapsedSeconds = Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;
    const labels = { method: request.method, route: normalizedRoute(request) };
    httpInFlight.dec();
    httpRequests.inc({ ...labels, status_code: String(reply.statusCode) });
    httpDuration.observe(labels, elapsedSeconds);
  };

  reply.once("finish", complete);
  reply.once("close", complete);
  next();
}

export function createMetricsRouter(): Router {
  const router = Router();
  router.get("/metrics", async (_request, reply) => {
    reply.setHeader("Content-Type", registry.contentType);
    reply.setHeader("Cache-Control", "no-store");
    reply.send(await registry.metrics());
  });
  return router;
}

export async function renderMetrics(): Promise<string> {
  return registry.metrics();
}
