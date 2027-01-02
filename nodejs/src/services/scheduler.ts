import { randomUUID } from "node:crypto";
import cron, { type ScheduledTask } from "node-cron";
import { RunTrigger } from "../domain/persistence.js";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { runPipeline } from "./pipeline.js";
import { runCpoPipelineFromSourceConfigs } from "./cpoPricingEngine/pipelineSourcesRunner.js";
import { formatError } from "../utils/errors.js";
import { runConfiguredNewsSourceWorkerCycle } from "./newsSources/worker.js";

export type SchedulerJobId = "daily_pipeline" | "cpo_sources_hourly" | "news_sources_poll";
type SchedulerRunTrigger = "cron" | "manual";

type SchedulerJobDescriptor = {
  id: SchedulerJobId;
  label: string;
  description: string;
  timezone: "UTC";
  expression: string;
  enabled: boolean;
  task: ScheduledTask | null;
  running: boolean;
  lastRunAt: string | null;
  lastRunTrigger: SchedulerRunTrigger | null;
  lastSuccessAt: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
  run: () => Promise<unknown>;
};

export type SchedulerJobStatus = {
  id: SchedulerJobId;
  label: string;
  description: string;
  timezone: "UTC";
  expression: string;
  enabled: boolean;
  scheduled: boolean;
  running: boolean;
  lastRunAt: string | null;
  lastRunTrigger: SchedulerRunTrigger | null;
  lastSuccessAt: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
};

export type SchedulerJobExecutionResult = {
  job: SchedulerJobStatus;
  skipped: boolean;
  reason: string | null;
};

export type SchedulerCommandTopic = "scheduler.job.run.requested";
export type SchedulerEventTopic =
  | "scheduler.command.dispatched"
  | "scheduler.job.completed"
  | "scheduler.job.skipped"
  | "scheduler.job.failed";

export type SchedulerEventEnvelope = {
  eventId: string;
  topic: SchedulerEventTopic;
  commandId: string;
  jobId: SchedulerJobId;
  trigger: SchedulerRunTrigger;
  schemaVersion: number;
  aggregateVersion: number | null;
  at: string;
  payload: Record<string, unknown>;
};

function normalizeCronExpression(value: string): string {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function dailyPipelineExpression(): string {
  return normalizeCronExpression(`${env.DAILY_POST_MINUTE_UTC} ${env.DAILY_POST_HOUR_UTC} * * *`);
}

const jobMap = new Map<SchedulerJobId, SchedulerJobDescriptor>();
let startedAtIso: string | null = null;
const schedulerSubscribers = new Map<SchedulerEventTopic, Set<(event: SchedulerEventEnvelope) => Promise<void> | void>>();
const schedulerEventJournal: SchedulerEventEnvelope[] = [];
const SCHEDULER_EVENT_JOURNAL_MAX = 200;

function appendSchedulerEvent(event: SchedulerEventEnvelope) {
  schedulerEventJournal.push(event);
  if (schedulerEventJournal.length > SCHEDULER_EVENT_JOURNAL_MAX) {
    schedulerEventJournal.splice(0, schedulerEventJournal.length - SCHEDULER_EVENT_JOURNAL_MAX);
  }
}

async function publishSchedulerEvent(
  topic: SchedulerEventTopic,
  input: {
    commandId: string;
    jobId: SchedulerJobId;
    trigger: SchedulerRunTrigger;
    payload: Record<string, unknown>;
  },
) {
  const event: SchedulerEventEnvelope = {
    eventId: randomUUID(),
    topic,
    commandId: input.commandId,
    jobId: input.jobId,
    trigger: input.trigger,
    schemaVersion: 1,
    aggregateVersion: null,
    at: new Date().toISOString(),
    payload: input.payload,
  };
  appendSchedulerEvent(event);
  const handlers = schedulerSubscribers.get(topic);
  if (!handlers || handlers.size === 0) return;
  for (const handler of handlers) {
    try {
      await handler(event);
    } catch (error) {
      logger.warn(
        {
          topic,
          eventId: event.eventId,
          jobId: event.jobId,
          error: formatError(error),
        },
        "scheduler_event_handler_failed",
      );
    }
  }
}

function toStatus(job: SchedulerJobDescriptor): SchedulerJobStatus {
  return {
    id: job.id,
    label: job.label,
    description: job.description,
    timezone: job.timezone,
    expression: job.expression,
    enabled: job.enabled,
    scheduled: Boolean(job.task),
    running: job.running,
    lastRunAt: job.lastRunAt,
    lastRunTrigger: job.lastRunTrigger,
    lastSuccessAt: job.lastSuccessAt,
    lastDurationMs: job.lastDurationMs,
    lastError: job.lastError,
  };
}

function ensureCronExpressionValid(expression: string) {
  const normalized = normalizeCronExpression(expression);
  if (!normalized) {
    throw new Error("cron expression cannot be empty");
  }
  if (!cron.validate(normalized)) {
    throw new Error(`invalid cron expression: ${normalized}`);
  }
  return normalized;
}

function stopJobTask(job: SchedulerJobDescriptor) {
  if (!job.task) return;
  job.task.stop();
  job.task.destroy();
  job.task = null;
}

function scheduleJobTask(job: SchedulerJobDescriptor) {
  stopJobTask(job);
  if (!job.enabled) return;
  job.task = cron.schedule(
    job.expression,
    async () => {
      try {
        await dispatchSchedulerJobNow(job.id, { trigger: "cron" });
      } catch (error) {
        logger.error({ jobId: job.id, error: formatError(error) }, "scheduler_job_cron_failed");
      }
    },
    { timezone: job.timezone },
  );
}

async function executeSchedulerJob(jobId: SchedulerJobId, trigger: SchedulerRunTrigger): Promise<SchedulerJobExecutionResult> {
  const job = jobMap.get(jobId);
  if (!job) {
    throw new Error(`Unknown scheduler job: ${jobId}`);
  }
  if (job.running) {
    return {
      job: toStatus(job),
      skipped: true,
      reason: "already_running",
    };
  }
  if (!job.enabled && trigger === "cron") {
    return {
      job: toStatus(job),
      skipped: true,
      reason: "disabled",
    };
  }

  const startedAt = Date.now();
  job.running = true;
  job.lastRunAt = new Date().toISOString();
  job.lastRunTrigger = trigger;
  let skipped = false;
  let reason: string | null = null;
  try {
    const result = await job.run();
    if (result && typeof result === "object" && (result as Record<string, unknown>).skipped === true) {
      skipped = true;
      reason = String((result as Record<string, unknown>).reason || "skipped");
    } else {
      job.lastSuccessAt = new Date().toISOString();
      job.lastError = null;
    }
    job.lastDurationMs = Date.now() - startedAt;
    logger.info(
      {
        jobId: job.id,
        trigger,
        skipped,
        reason,
        durationMs: job.lastDurationMs,
      },
      "scheduler_job_completed",
    );
    return {
      job: toStatus(job),
      skipped,
      reason,
    };
  } catch (error) {
    job.lastDurationMs = Date.now() - startedAt;
    job.lastError = error instanceof Error ? error.message : String(error);
    logger.error(
      {
        jobId: job.id,
        trigger,
        durationMs: job.lastDurationMs,
        error: formatError(error),
      },
      "scheduler_job_failed",
    );
    throw error;
  } finally {
    job.running = false;
  }
}

async function dispatchSchedulerJobCommand(
  jobId: SchedulerJobId,
  trigger: SchedulerRunTrigger,
): Promise<SchedulerJobExecutionResult> {
  const commandId = randomUUID();
  const requestedAt = new Date().toISOString();
  logger.info(
    {
      commandId,
      topic: "scheduler.job.run.requested",
      jobId,
      trigger,
      requestedAt,
    },
    "scheduler_command_dispatched",
  );
  await publishSchedulerEvent("scheduler.command.dispatched", {
    commandId,
    jobId,
    trigger,
    payload: {
      commandTopic: "scheduler.job.run.requested",
      requestedAt,
    },
  });

  try {
    const result = await executeSchedulerJob(jobId, trigger);
    const payload: Record<string, unknown> = {
      skipped: result.skipped,
      reason: result.reason,
      durationMs: result.job.lastDurationMs,
      finishedAt: new Date().toISOString(),
    };
    if (result.skipped) {
      await publishSchedulerEvent("scheduler.job.skipped", {
        commandId,
        jobId,
        trigger,
        payload,
      });
    } else {
      await publishSchedulerEvent("scheduler.job.completed", {
        commandId,
        jobId,
        trigger,
        payload,
      });
    }
    return result;
  } catch (error) {
    await publishSchedulerEvent("scheduler.job.failed", {
      commandId,
      jobId,
      trigger,
      payload: {
        error: error instanceof Error ? error.message : String(error),
        finishedAt: new Date().toISOString(),
      },
    });
    throw error;
  }
}

function createJobs() {
  const dailyJob: SchedulerJobDescriptor = {
    id: "daily_pipeline",
    label: "Daily News Pipeline",
    description: "Runs main news ingestion pipeline at configured daily UTC minute/hour.",
    timezone: "UTC",
    expression: ensureCronExpressionValid(dailyPipelineExpression()),
    enabled: true,
    task: null,
    running: false,
    lastRunAt: null,
    lastRunTrigger: null,
    lastSuccessAt: null,
    lastDurationMs: null,
    lastError: null,
    run: async () => {
      await runPipeline({ trigger: RunTrigger.scheduled });
      return { skipped: false };
    },
  };

  const cpoHourlyJob: SchedulerJobDescriptor = {
    id: "cpo_sources_hourly",
    label: "CPO Sources Hourly Scrape",
    description: "Runs CPO pricing source pipeline hourly for enabled source configs.",
    timezone: "UTC",
    expression: ensureCronExpressionValid("0 * * * *"),
    enabled: true,
    task: null,
    running: false,
    lastRunAt: null,
    lastRunTrigger: null,
    lastSuccessAt: null,
    lastDurationMs: null,
    lastError: null,
    run: async () => {
      const output = await runCpoPipelineFromSourceConfigs({
        allowEmptyPlan: true,
        triggeredBy: "scheduler:cpo_sources_hourly",
      });
      if (output.skipped) {
        return { skipped: true, reason: output.message || "no_enabled_sources" };
      }
      return { skipped: false };
    },
  };

  const newsSourcesJob: SchedulerJobDescriptor = {
    id: "news_sources_poll",
    label: "News Sources Poll",
    description: "Runs due RSS and scrape sources through the bounded ingestion worker pool.",
    timezone: "UTC",
    expression: ensureCronExpressionValid(env.NEWS_SOURCE_WORKER_CRON),
    enabled: env.NEWS_SOURCE_WORKER_ENABLED,
    task: null,
    running: false,
    lastRunAt: null,
    lastRunTrigger: null,
    lastSuccessAt: null,
    lastDurationMs: null,
    lastError: null,
    run: async () => runConfiguredNewsSourceWorkerCycle(),
  };

  jobMap.set(dailyJob.id, dailyJob);
  jobMap.set(cpoHourlyJob.id, cpoHourlyJob);
  jobMap.set(newsSourcesJob.id, newsSourcesJob);
}

function ensureJobsInitialized() {
  if (jobMap.size > 0) return;
  createJobs();
}

export function startScheduler() {
  stopScheduler();
  ensureJobsInitialized();
  for (const job of jobMap.values()) {
    scheduleJobTask(job);
  }
  startedAtIso = new Date().toISOString();
  logger.info(
    {
      startedAt: startedAtIso,
      jobs: [...jobMap.values()].map((job) => ({
        id: job.id,
        expression: job.expression,
        enabled: job.enabled,
      })),
    },
    "scheduler_started",
  );
}

export function stopScheduler() {
  for (const job of jobMap.values()) {
    stopJobTask(job);
    job.running = false;
  }
  if (startedAtIso) {
    logger.info("scheduler_stopped");
  }
  startedAtIso = null;
}

export function listSchedulerJobs(): SchedulerJobStatus[] {
  ensureJobsInitialized();
  return [...jobMap.values()]
    .map((job) => toStatus(job))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function updateSchedulerJob(
  jobId: SchedulerJobId,
  patch: {
    expression?: string;
    enabled?: boolean;
  },
): SchedulerJobStatus {
  ensureJobsInitialized();
  const job = jobMap.get(jobId);
  if (!job) {
    throw new Error(`Unknown scheduler job: ${jobId}`);
  }

  if (patch.expression !== undefined) {
    job.expression = ensureCronExpressionValid(String(patch.expression || ""));
  }
  if (patch.enabled !== undefined) {
    job.enabled = Boolean(patch.enabled);
  }
  scheduleJobTask(job);
  logger.info(
    {
      jobId: job.id,
      expression: job.expression,
      enabled: job.enabled,
      scheduled: Boolean(job.task),
    },
    "scheduler_job_updated",
  );
  return toStatus(job);
}

export function onSchedulerEvent(
  topic: SchedulerEventTopic,
  handler: (event: SchedulerEventEnvelope) => Promise<void> | void,
): () => void {
  const existing = schedulerSubscribers.get(topic) || new Set<(event: SchedulerEventEnvelope) => Promise<void> | void>();
  existing.add(handler);
  schedulerSubscribers.set(topic, existing);
  return () => {
    const current = schedulerSubscribers.get(topic);
    if (!current) return;
    current.delete(handler);
    if (current.size === 0) {
      schedulerSubscribers.delete(topic);
    }
  };
}

export function listSchedulerEvents(jobId?: SchedulerJobId): SchedulerEventEnvelope[] {
  if (!jobId) return [...schedulerEventJournal];
  return schedulerEventJournal.filter((item) => item.jobId === jobId);
}

export async function dispatchSchedulerJobNow(
  jobId: SchedulerJobId,
  options?: { trigger?: SchedulerRunTrigger },
): Promise<SchedulerJobExecutionResult> {
  ensureJobsInitialized();
  return dispatchSchedulerJobCommand(jobId, options?.trigger || "manual");
}

export async function runSchedulerJobNow(jobId: SchedulerJobId): Promise<SchedulerJobExecutionResult> {
  return dispatchSchedulerJobNow(jobId, { trigger: "manual" });
}

export function schedulerStatus() {
  ensureJobsInitialized();
  const daily = jobMap.get("daily_pipeline");
  const expression = daily?.expression || dailyPipelineExpression();
  return {
    running: Boolean(daily?.task),
    expression,
    timezone: "UTC",
    startedAt: startedAtIso,
    hourUtc: env.DAILY_POST_HOUR_UTC,
    minuteUtc: env.DAILY_POST_MINUTE_UTC,
    jobs: listSchedulerJobs(),
  };
}
