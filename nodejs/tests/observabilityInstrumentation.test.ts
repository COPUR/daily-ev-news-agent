import fs from "node:fs";
import path from "node:path";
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

  it("loads the heavyweight telemetry SDK only when telemetry is configured", () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), "src", "infrastructure", "observability", "otelCollectorSelection.ts"),
      "utf8",
    );

    expect(source).toContain('import("@opentelemetry/auto-instrumentations-node")');
    expect(source).not.toContain('import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node"');
  });
});
