import { SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";

export async function withPipelineRunTrace<T extends { status: string }>(
  input: { runId: string; trigger: string; correlationId?: string },
  operation: () => Promise<T>,
  tracing: Tracer = trace.getTracer("daily-ev-news-agent.pipeline"),
): Promise<T> {
  const attributes: Record<string, string> = {
    "pipeline.run_id": input.runId,
    "pipeline.trigger": input.trigger,
  };
  if (input.correlationId) {
    attributes["pipeline.correlation_id"] = input.correlationId;
  }
  return tracing.startActiveSpan(
    "pipeline.run",
    {
      attributes,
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
