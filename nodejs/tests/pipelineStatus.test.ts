import { describe, expect, it } from "vitest";
import { RunStatus } from "../src/domain/persistence.js";
import { derivePipelineRunStatus, shouldRunContentStages } from "../src/services/pipelineStatus.js";

describe("pipeline status policy", () => {
  it("reports ingestion errors as partial unless the run itself failed", () => {
    expect(derivePipelineRunStatus(null, 0)).toBe(RunStatus.success);
    expect(derivePipelineRunStatus(null, 2)).toBe(RunStatus.partial);
    expect(derivePipelineRunStatus("database unavailable", 0)).toBe(RunStatus.failed);
  });

  it("runs content stages only when this run persisted new raw items", () => {
    expect(shouldRunContentStages(1)).toBe(true);
    expect(shouldRunContentStages(0)).toBe(false);
    expect(shouldRunContentStages(Number.NaN)).toBe(false);
  });
});
