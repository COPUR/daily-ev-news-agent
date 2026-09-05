import pino from "pino";
import { isSpanContextValid, trace } from "@opentelemetry/api";
import { env } from "../config/env.js";

export function activeTraceContext(): { traceId: string; spanId: string } | null {
  const context = trace.getActiveSpan()?.spanContext();
  if (!context || !isSpanContextValid(context)) return null;
  return { traceId: context.traceId, spanId: context.spanId };
}

export const logger = pino({
  level: env.LOG_LEVEL_RESOLVED,
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: [
      "authorization",
      "headers.authorization",
      "req.headers.authorization",
      "x-internal-authorization",
      "headers.x-internal-authorization",
      "req.headers.x-internal-authorization",
      "password",
      "token",
      "secret",
      "apiKey",
    ],
    censor: "[REDACTED]",
  },
  mixin() {
    const context = activeTraceContext();
    if (!context) return {};
    return { trace_id: context.traceId, span_id: context.spanId };
  },
});
