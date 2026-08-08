import { describe, expect, it, vi } from "vitest";
import type { Span, Tracer } from "@opentelemetry/api";
import { SpanStatusCode } from "@opentelemetry/api";
import { withPipelineRunTrace } from "../src/infrastructure/observability/pipelineRunTracing.js";

function tracingHarness() {
  const span = {
    setAttribute: vi.fn(),
    setStatus: vi.fn(),
    recordException: vi.fn(),
    end: vi.fn(),
  } as unknown as Span;
  const startActiveSpan = vi.fn(async (
    _name: string,
    _options: unknown,
    operation: (activeSpan: Span) => Promise<unknown>,
  ) => operation(span));
  return {
    span,
    startActiveSpan,
    tracer: { startActiveSpan } as unknown as Tracer,
  };
}

describe("pipeline run tracing", () => {
  it("records the run identity and successful outcome on one active span", async () => {
    const harness = tracingHarness();

    const result = await withPipelineRunTrace(
      { runId: "run-123", trigger: "scheduled" },
      async () => ({ status: "success" }),
      harness.tracer,
    );

    expect(result).toEqual({ status: "success" });
    expect(harness.startActiveSpan).toHaveBeenCalledWith(
      "pipeline.run",
      expect.objectContaining({
        attributes: {
          "pipeline.run_id": "run-123",
          "pipeline.trigger": "scheduled",
        },
      }),
      expect.any(Function),
    );
    expect(harness.span.setAttribute).toHaveBeenCalledWith("pipeline.status", "success");
    expect(harness.span.end).toHaveBeenCalledOnce();
  });

  it("marks failed outcomes and thrown errors without leaking operation data", async () => {
    const failedHarness = tracingHarness();
    await withPipelineRunTrace(
      { runId: "run-failed", trigger: "api" },
      async () => ({ status: "failed" }),
      failedHarness.tracer,
    );
    expect(failedHarness.span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR });

    const thrownHarness = tracingHarness();
    const failure = new Error("synthetic failure");
    await expect(withPipelineRunTrace(
      { runId: "run-thrown", trigger: "manual" },
      async () => { throw failure; },
      thrownHarness.tracer,
    )).rejects.toThrow("synthetic failure");
    expect(thrownHarness.span.recordException).toHaveBeenCalledWith(failure);
    expect(thrownHarness.span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR });
    expect(thrownHarness.span.end).toHaveBeenCalledOnce();
  });
});
