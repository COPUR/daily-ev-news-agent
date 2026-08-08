import { RunStatus, type RunStatus as PipelineRunStatus } from "../domain/persistence.js";

export function shouldRunContentStages(itemsIngested: number): boolean {
  return Number.isFinite(itemsIngested) && itemsIngested > 0;
}

export function derivePipelineRunStatus(runError: string | null, ingestionErrorsCount: number): PipelineRunStatus {
  if (runError) return RunStatus.failed;
  if (ingestionErrorsCount > 0) return RunStatus.partial;
  return RunStatus.success;
}
