import { describe, expect, it } from "vitest";
import { buildPipelineTrace } from "../src/services/pipelineTrace.js";

describe("pipeline trace read model", () => {
  it("builds an ordered, redacted evidence timeline for a run", () => {
    const trace = buildPipelineTrace({
      run: {
        _id: "run-1",
        status: "partial",
        trigger: "api",
        startedAt: new Date("2026-08-08T09:00:00.000Z"),
        finishedAt: new Date("2026-08-08T09:01:00.000Z"),
        durationMs: 60_000,
        itemsIngested: 4,
        itemsNormalized: 4,
        duplicatesCount: 1,
        selectedCount: 2,
        errorsCount: 1,
        correlationId: "corr-1",
        traceId: "trace-1",
        summary: {
          sources: [{ sourceId: "source-1", sourceName: "Example", fetched: 5, ingested: 4 }],
        },
      },
      logs: [
        {
          _id: "log-1",
          runId: "run-1",
          ts: new Date("2026-08-08T09:00:10.000Z"),
          level: "error",
          step: "ingestion",
          sourceId: "source-1",
          message: "Source completed with errors",
          durationMs: 1200,
          traceId: "trace-1",
          spanId: "span-1",
          payload: {
            scrapeAdvisory: {
              status: "completed",
              advisory: true,
              action: "review_selectors",
              diagnosis: "Selectors no longer match.",
              issueCodes: ["SELECTOR_FALLBACK", "EMPTY_RESULT"],
              confidence: 0.91,
              provider: "ollama",
              model: "qwen3.5:latest",
            },
          },
        },
        {
          _id: "log-2",
          runId: "run-1",
          ts: new Date("2026-08-08T09:00:20.000Z"),
          level: "info",
          step: "normalization",
          message: "Normalization completed",
          durationMs: 400,
          payload: { created: 4 },
        },
        {
          _id: "log-3",
          runId: "run-1",
          ts: new Date("2026-08-08T09:00:40.000Z"),
          level: "warning",
          step: "turkish_news",
          message: "Turkish conversion completed with rejected model output",
          durationMs: 700,
          payload: { converted: 1, rejected: 1 },
        },
      ],
      aiRuns: [{
        id: "ai-1",
        taskId: "scraper.diagnostics.v1",
        taskVersion: 1,
        pipelineRunId: "run-1",
        correlationId: "corr-1",
        status: "completed",
        provider: "ollama",
        model: "qwen3.5:latest",
        durationMs: 800,
        policyVersion: 4,
        inputPreview: "must-not-leak",
        outputPreview: "must-not-leak",
      }],
    });

    expect(trace.run).toMatchObject({
      id: "run-1",
      status: "partial",
      correlationId: "corr-1",
      traceId: "trace-1",
    });
    expect(trace.stages.map((stage) => stage.id)).toEqual([
      "ingestion",
      "normalization",
      "enrichment",
      "dedup",
      "post_generation",
      "turkish_news",
    ]);
    expect(trace.stages[0]).toMatchObject({ status: "failed", durationMs: 1200, logCount: 1 });
    expect(trace.stages.at(-1)).toMatchObject({ id: "turkish_news", status: "attention", logCount: 1 });
    expect(trace.advisories).toEqual([expect.objectContaining({
      sourceId: "source-1",
      action: "review_selectors",
      issueCodes: ["SELECTOR_FALLBACK", "EMPTY_RESULT"],
    })]);
    expect(trace.aiRuns[0]).toMatchObject({ id: "ai-1", taskId: "scraper.diagnostics.v1" });
    expect(JSON.stringify(trace)).not.toContain("must-not-leak");
  });
});
