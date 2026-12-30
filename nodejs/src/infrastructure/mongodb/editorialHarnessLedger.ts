import crypto from "node:crypto";
import { AiHarnessRunModel } from "./models.js";
import { redactPublishingData } from "../../services/newsPublishing/guardrails.js";
import type {
  AiHarnessRunRecord,
  AppendAiHarnessStepInput,
  CompleteAiHarnessRunInput,
  EditorialHarnessLedgerPort,
  FailAiHarnessRunInput,
  RecordAiHarnessEvaluationInput,
  StartAiHarnessRunInput,
} from "../../services/editorialHarness/ports.js";

function normalizedText(value: unknown, maxChars = 2_000): string | null {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 3)}...`;
}

function redactedRecord(value: unknown): Record<string, unknown> | null {
  const redacted = redactPublishingData(value);
  return redacted && typeof redacted === "object" && !Array.isArray(redacted)
    ? (redacted as Record<string, unknown>)
    : null;
}

function positiveInt(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export class MongooseEditorialHarnessLedger implements EditorialHarnessLedgerPort {
  async startRun(input: StartAiHarnessRunInput): Promise<AiHarnessRunRecord> {
    const id = crypto.randomUUID();
    const row = await AiHarnessRunModel.create({
      id,
      taskId: normalizedText(input.taskId, 160) || "unknown",
      taskVersion: positiveInt(input.taskVersion, 1),
      policyVersion: input.policyVersion == null ? null : positiveInt(input.policyVersion),
      pipelineRunId: normalizedText(input.pipelineRunId, 160),
      articleId: input.articleId ?? null,
      correlationId: normalizedText(input.correlationId, 160) || "unknown",
      traceId: normalizedText(input.traceId, 128),
      spanId: normalizedText(input.spanId, 64),
      provider: normalizedText(input.provider, 120),
      model: normalizedText(input.model, 240),
      inputSha256: normalizedText(input.inputSha256, 128) || "unknown",
      inputPreview: normalizedText(redactPublishingData(input.inputPreview), 1_200),
      metadata: redactedRecord(input.metadata),
      steps: [],
      evaluations: [],
    });
    return { id, startedAt: row.get("startedAt") as Date };
  }

  async appendStep(input: AppendAiHarnessStepInput): Promise<void> {
    const result = await AiHarnessRunModel.updateOne({ id: input.runId }, { $push: { steps: {
      id: crypto.randomUUID(), sequence: positiveInt(input.sequence), name: normalizedText(input.name, 160) || "unknown",
      status: input.status, inputSha256: normalizedText(input.inputSha256, 128), outputSha256: normalizedText(input.outputSha256, 128),
      preview: normalizedText(redactPublishingData(input.preview), 1_200), durationMs: input.durationMs == null ? null : positiveInt(input.durationMs),
      errorCode: normalizedText(input.errorCode, 160), errorMessage: normalizedText(redactPublishingData(input.errorMessage), 1_000),
    } } });
    if (result.matchedCount !== 1) throw new Error(`AI harness run ${input.runId} was not found.`);
  }

  async completeRun(input: CompleteAiHarnessRunInput): Promise<void> {
    const result = await AiHarnessRunModel.updateOne({ id: input.runId, status: "running" }, { $set: {
      status: "completed", durationMs: positiveInt(input.durationMs), finishedAt: new Date(), provider: normalizedText(input.provider, 120),
      model: normalizedText(input.model, 240), outputSha256: normalizedText(input.outputSha256, 128),
      outputPreview: normalizedText(redactPublishingData(input.outputPreview), 1_200), metadata: redactedRecord(input.metadata),
      errorCode: null, errorMessage: null,
    } });
    if (result.matchedCount !== 1) throw new Error(`AI harness run ${input.runId} is missing or already terminal.`);
  }

  async failRun(input: FailAiHarnessRunInput): Promise<void> {
    const result = await AiHarnessRunModel.updateOne({ id: input.runId, status: "running" }, { $set: {
      status: input.status, durationMs: positiveInt(input.durationMs), finishedAt: new Date(),
      errorCode: normalizedText(input.errorCode, 160) || "unknown", errorMessage: normalizedText(redactPublishingData(input.errorMessage), 1_000),
    } });
    if (result.matchedCount !== 1) throw new Error(`AI harness run ${input.runId} is missing or already terminal.`);
  }

  async recordEvaluation(input: RecordAiHarnessEvaluationInput): Promise<void> {
    const result = await AiHarnessRunModel.updateOne({ id: input.runId }, { $push: { evaluations: {
      id: crypto.randomUUID(), fixtureId: normalizedText(input.fixtureId, 200), evaluator: normalizedText(input.evaluator, 160) || "unknown",
      status: normalizedText(input.status, 80) || "unknown", score: input.score == null || !Number.isFinite(input.score) ? null : input.score,
      details: redactedRecord(input.details),
    } } });
    if (result.matchedCount !== 1) throw new Error(`AI harness run ${input.runId} was not found.`);
  }
}
