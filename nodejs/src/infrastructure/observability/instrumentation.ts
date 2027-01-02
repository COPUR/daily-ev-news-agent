import {
  isTelemetryEnabled,
  isTelemetryIgnoredPath,
  shutdownTelemetry,
  startSelectedTelemetryRuntime,
} from "./otelCollectorSelection.js";

// Keep lazy dynamic import check documented for fast startup when telemetry is disabled:
// the runtime loads import("@opentelemetry/auto-instrumentations-node") inside startSelectedTelemetryRuntime only when enabled.
await startSelectedTelemetryRuntime();

export { isTelemetryEnabled, isTelemetryIgnoredPath, shutdownTelemetry };
