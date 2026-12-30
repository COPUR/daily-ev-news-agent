export type AiHarnessRunStatus = "running" | "completed" | "blocked" | "failed";
export type AiHarnessStepStatus = "completed" | "blocked" | "failed";

export type AiHarnessRunRecord = {
  id: string;
  startedAt: Date;
};

export type StartAiHarnessRunInput = {
  taskId: string;
  taskVersion: number;
  policyVersion: number | null;
  pipelineRunId?: string | null;
  articleId?: string | null;
  correlationId: string;
  traceId?: string | null;
  spanId?: string | null;
  provider: string;
  model?: string | null;
  inputSha256: string;
  inputPreview: string | null;
  metadata: Record<string, unknown>;
};

export type AppendAiHarnessStepInput = {
  runId: string;
  sequence: number;
  name: string;
  status: AiHarnessStepStatus;
  inputSha256?: string | null;
  outputSha256?: string | null;
  preview?: string | null;
  durationMs?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
};

export type CompleteAiHarnessRunInput = {
  runId: string;
  durationMs: number;
  provider: string;
  model: string;
  outputSha256: string;
  outputPreview: string | null;
  metadata: Record<string, unknown>;
};

export type FailAiHarnessRunInput = {
  runId: string;
  status: "blocked" | "failed";
  durationMs: number;
  errorCode: string;
  errorMessage: string;
};

export type RecordAiHarnessEvaluationInput = {
  runId: string;
  fixtureId?: string | null;
  evaluator: string;
  status: string;
  score?: number | null;
  details: Record<string, unknown>;
};

export interface EditorialHarnessLedgerPort {
  startRun(input: StartAiHarnessRunInput): Promise<AiHarnessRunRecord>;
  appendStep(input: AppendAiHarnessStepInput): Promise<void>;
  completeRun(input: CompleteAiHarnessRunInput): Promise<void>;
  failRun(input: FailAiHarnessRunInput): Promise<void>;
  recordEvaluation(input: RecordAiHarnessEvaluationInput): Promise<void>;
}
