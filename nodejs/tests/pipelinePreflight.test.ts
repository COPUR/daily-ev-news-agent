import { describe, expect, it } from "vitest";
import { evaluatePipelinePreflight } from "../src/services/pipelinePreflight.js";

const healthyState = {
  checkedAt: "2026-08-11T06:00:00.000Z",
  database: { reachable: true, writablePrimary: true, topology: "replica-set" },
  enabledSourceCount: 28,
  activeRuns: [],
  runtime: {
    schedulerRunning: true,
    outboxEnabled: true,
    outboxDispatcherEnabled: true,
    outboxDispatcherStarted: true,
    outboxBrokerConnected: true,
    outboxDeliveryFailureCount: 0,
    llmProvider: "ollama",
    llmModel: "qwen3.5:latest",
    llmConfigured: true,
    llmReachable: true,
    llmDetail: "qwen3.5:latest available",
  },
};

describe("pipeline preflight", () => {
  it("returns a ready cross-check list for a healthy runtime", () => {
    const result = evaluatePipelinePreflight(healthyState);

    expect(result.ready).toBe(true);
    expect(result.blockers).toEqual([]);
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "database.mongodb", status: "ready", required: true }),
      expect.objectContaining({ id: "sources.enabled", status: "ready", required: true }),
      expect.objectContaining({ id: "pipeline.active_run", status: "ready", required: true }),
      expect.objectContaining({ id: "llm.active_provider", status: "ready", required: false }),
    ]));
  });

  it("blocks unsafe starts and preserves non-critical warnings", () => {
    const result = evaluatePipelinePreflight({
      ...healthyState,
      database: { reachable: true, writablePrimary: false, topology: "replica-set" },
      enabledSourceCount: 0,
      activeRuns: [{ runId: "run-active", trigger: "scheduled", startedAt: "2026-08-11T05:59:00.000Z" }],
      runtime: {
        ...healthyState.runtime,
        outboxDispatcherStarted: false,
        llmReachable: false,
        llmDetail: "active provider probe failed",
      },
    });

    expect(result.ready).toBe(false);
    expect(result.blockers.map((item) => item.id)).toEqual([
      "database.mongodb",
      "sources.enabled",
      "pipeline.active_run",
    ]);
    expect(result.warnings.map((item) => item.id)).toEqual(expect.arrayContaining([
      "eventing.outbox_dispatcher",
      "llm.active_provider",
    ]));
    expect(result.checks.find((item) => item.id === "pipeline.active_run")?.detail).toContain("run-active");
  });

  it("warns without blocking when broker delivery is temporarily unavailable", () => {
    const result = evaluatePipelinePreflight({
      ...healthyState,
      runtime: { ...healthyState.runtime, outboxBrokerConnected: false },
    });

    expect(result.ready).toBe(true);
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "eventing.outbox_dispatcher", status: "warning" }),
    ]));
    expect(result.checks.find((item) => item.id === "eventing.outbox_dispatcher")?.detail)
      .toContain("events remain recoverable in MongoDB");
  });

  it("surfaces failed outbox deliveries without putting Kafka on the transaction path", () => {
    const result = evaluatePipelinePreflight({
      ...healthyState,
      runtime: { ...healthyState.runtime, outboxDeliveryFailureCount: 7 },
    });

    expect(result.ready).toBe(true);
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "eventing.outbox_dispatcher", status: "warning" }),
    ]));
    expect(result.checks.find((item) => item.id === "eventing.outbox_dispatcher")?.detail)
      .toContain("7 failed/dead outbox event(s)");
  });
});
