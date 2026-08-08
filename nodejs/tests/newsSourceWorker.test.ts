import { beforeEach, describe, expect, it, vi } from "vitest";

const runPipelineMock = vi.fn();
const runWithRuntimeLeaseMock = vi.fn();

vi.mock("../src/services/pipeline.js", () => ({ runPipeline: runPipelineMock }));
vi.mock("../src/services/runtimeLease.js", () => ({ runWithRuntimeLease: runWithRuntimeLeaseMock }));

describe("news source worker", () => {
  beforeEach(() => {
    runPipelineMock.mockReset();
    runWithRuntimeLeaseMock.mockReset();
  });

  it("runs an ingestion-only scheduled pipeline while holding a distributed lease", async () => {
    runPipelineMock.mockResolvedValue({ runId: "run-1", status: "success" });
    runWithRuntimeLeaseMock.mockImplementation(async (input: { task: () => Promise<unknown>; leaseName: string }) => ({
      acquired: true,
      leaseName: input.leaseName,
      result: await input.task(),
    }));
    const { runConfiguredNewsSourceWorkerCycle } = await import("../src/services/newsSources/worker.js");
    const result = await runConfiguredNewsSourceWorkerCycle();
    expect(runPipelineMock).toHaveBeenCalledWith({
      trigger: "scheduled",
      respectPolling: true,
      skipPublishing: true,
    });
    expect(result).toMatchObject({ skipped: false, runId: "run-1" });
  });

  it("skips when another replica owns the worker lease", async () => {
    runWithRuntimeLeaseMock.mockResolvedValue({ acquired: false, leaseName: "news_source_worker", result: null });
    const { runConfiguredNewsSourceWorkerCycle } = await import("../src/services/newsSources/worker.js");
    await expect(runConfiguredNewsSourceWorkerCycle()).resolves.toMatchObject({
      skipped: true,
      reason: "lease_not_acquired",
    });
    expect(runPipelineMock).not.toHaveBeenCalled();
  });
});
