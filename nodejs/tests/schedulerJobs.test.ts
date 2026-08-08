import { beforeEach, describe, expect, it, vi } from "vitest";

const scheduledTasks: Array<{
  expression: string;
  callback: () => Promise<void> | void;
  options: { timezone?: string };
  task: { stop: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> };
}> = [];

const cronScheduleMock = vi.fn((expression: string, callback: () => Promise<void> | void, options: { timezone?: string }) => {
  const task = {
    stop: vi.fn(),
    destroy: vi.fn(),
  };
  scheduledTasks.push({ expression, callback, options, task });
  return task;
});

const cronValidateMock = vi.fn((expression: string) => {
  const normalized = String(expression || "").trim();
  return /^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/.test(normalized);
});

const runPipelineMock = vi.fn(async () => {});
const runCpoPipelineFromSourcesMock = vi.fn(async () => ({ skipped: false }));
const runNewsSourceWorkerCycleMock = vi.fn(async () => ({ skipped: false, reason: null }));

vi.mock("node-cron", () => ({
  default: {
    schedule: cronScheduleMock,
    validate: cronValidateMock,
  },
  schedule: cronScheduleMock,
  validate: cronValidateMock,
}));

vi.mock("../src/services/pipeline.js", () => ({
  runPipeline: runPipelineMock,
}));

vi.mock("../src/services/cpoPricingEngine/pipelineSourcesRunner.js", () => ({
  runCpoPipelineFromSourceConfigs: runCpoPipelineFromSourcesMock,
}));

vi.mock("../src/services/newsSources/worker.js", () => ({
  runConfiguredNewsSourceWorkerCycle: runNewsSourceWorkerCycleMock,
}));

describe("scheduler jobs", () => {
  beforeEach(() => {
    scheduledTasks.length = 0;
    cronScheduleMock.mockClear();
    cronValidateMock.mockClear();
    runPipelineMock.mockClear();
    runCpoPipelineFromSourcesMock.mockClear();
    runNewsSourceWorkerCycleMock.mockClear();
    vi.resetModules();
  });

  it("starts and registers daily, source worker, and hourly CPO jobs", async () => {
    const scheduler = await import("../src/services/scheduler.js");
    scheduler.startScheduler();

    const jobs = scheduler.listSchedulerJobs();
    expect(jobs.map((job) => job.id)).toEqual(["cpo_sources_hourly", "daily_pipeline", "news_sources_poll"]);

    const cpoJob = jobs.find((job) => job.id === "cpo_sources_hourly");
    expect(cpoJob?.expression).toBe("0 * * * *");
    expect(cpoJob?.enabled).toBe(true);
    expect(cpoJob?.scheduled).toBe(true);

    const newsJob = jobs.find((job) => job.id === "news_sources_poll");
    expect(newsJob?.expression).toBe("*/15 * * * *");
    expect(newsJob?.enabled).toBe(false);
    expect(newsJob?.scheduled).toBe(false);

    expect(cronScheduleMock).toHaveBeenCalledTimes(2);
    scheduler.stopScheduler();
  });

  it("runs the source worker manually through its lease-aware adapter", async () => {
    const scheduler = await import("../src/services/scheduler.js");
    scheduler.startScheduler();
    const result = await scheduler.runSchedulerJobNow("news_sources_poll");
    expect(result.skipped).toBe(false);
    expect(runNewsSourceWorkerCycleMock).toHaveBeenCalledTimes(1);
    scheduler.stopScheduler();
  });

  it("updates job expression and enabled flag with validation", async () => {
    const scheduler = await import("../src/services/scheduler.js");
    scheduler.startScheduler();

    const updated = scheduler.updateSchedulerJob("cpo_sources_hourly", {
      expression: "15 * * * *",
      enabled: false,
    });
    expect(updated.expression).toBe("15 * * * *");
    expect(updated.enabled).toBe(false);
    expect(updated.scheduled).toBe(false);

    expect(() =>
      scheduler.updateSchedulerJob("cpo_sources_hourly", {
        expression: "invalid",
      }),
    ).toThrow(/invalid cron expression/i);

    scheduler.stopScheduler();
  });

  it("runs a scheduler job manually and records runtime status", async () => {
    const scheduler = await import("../src/services/scheduler.js");
    scheduler.startScheduler();

    const result = await scheduler.runSchedulerJobNow("cpo_sources_hourly");
    expect(result.skipped).toBe(false);
    expect(runCpoPipelineFromSourcesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        allowEmptyPlan: true,
        triggeredBy: "scheduler:cpo_sources_hourly",
      }),
    );

    const cpoJob = scheduler.listSchedulerJobs().find((job) => job.id === "cpo_sources_hourly");
    expect(cpoJob?.lastRunAt).toBeTruthy();
    expect(cpoJob?.lastSuccessAt).toBeTruthy();
    expect(cpoJob?.lastDurationMs).not.toBeNull();

    scheduler.stopScheduler();
  });

  it("dispatches scheduler command/events instead of invoking job directly", async () => {
    const scheduler = await import("../src/services/scheduler.js");
    scheduler.startScheduler();

    const seenTopics: string[] = [];
    const stopDispatch = scheduler.onSchedulerEvent("scheduler.command.dispatched", (event) => {
      seenTopics.push(event.topic);
      expect(event.jobId).toBe("cpo_sources_hourly");
    });
    const stopCompleted = scheduler.onSchedulerEvent("scheduler.job.completed", (event) => {
      seenTopics.push(event.topic);
      expect(event.payload.skipped).toBe(false);
    });

    const result = await scheduler.dispatchSchedulerJobNow("cpo_sources_hourly");
    stopDispatch();
    stopCompleted();

    expect(result.skipped).toBe(false);
    expect(seenTopics).toEqual(["scheduler.command.dispatched", "scheduler.job.completed"]);
    expect(scheduler.listSchedulerEvents("cpo_sources_hourly").length).toBeGreaterThanOrEqual(2);

    scheduler.stopScheduler();
  });
});
