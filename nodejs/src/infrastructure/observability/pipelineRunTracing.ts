import { SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";

const tracer = trace.getTracer("daily-ev-news-agent.pipeline");

export async function withPipelineRunTrace<T extends { status: string }>(
  input: { runId: string; trigger: string },
  operation: () => Promise<T>,
  tracing: Tracer = tracer,
): Promise<T> {
  return tracing.startActiveSpan(
    "pipeline.run",
    {
      attributes: {
        "pipeline.run_id": input.runId,
        "pipeline.trigger": input.trigger,
      },
    },
    async (span) => {
      try {
        const result = await operation();
        span.setAttribute("pipeline.status", result.status);
        if (result.status === "failed") span.setStatus({ code: SpanStatusCode.ERROR });
        return result;
      } catch (error) {
        span.recordException(error instanceof Error ? error : String(error));
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    },
  );
}
