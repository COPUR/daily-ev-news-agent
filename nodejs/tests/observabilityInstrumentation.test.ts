import { describe, expect, it } from "vitest";
import { isTelemetryIgnoredPath } from "../src/infrastructure/observability/instrumentation.js";

describe("OpenTelemetry HTTP filtering", () => {
  it.each([
    "/health",
    "/health/verbose?probe=false",
    "/api/health",
    "/api/health/dependencies",
    "/metrics",
    "/api/metrics",
  ])("excludes operational endpoint %s", (path) => {
    expect(isTelemetryIgnoredPath(path)).toBe(true);
  });

  it.each([
    "/healthcare",
    "/metrics-report",
    "/api/articles/page",
    undefined,
  ])("keeps workload endpoint %s", (path) => {
    expect(isTelemetryIgnoredPath(path)).toBe(false);
  });
});
