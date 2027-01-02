import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Given, Then, When } from "@cucumber/cucumber";
import type { DenAcceptanceWorld } from "../support/world.js";
import type { LlmGatewayPort, LlmGatewayTaskRequest, LlmGatewayTaskResponse } from "../../../src/services/llmGateway/index.js";
import { EDITORIAL_RECOMMENDATION_TASK_ID } from "../../../src/services/editorialHarness/contracts.js";
import { EditorialRecommendationService } from "../../../src/services/editorialHarness/service.js";
import type { EditorialHarnessLedgerPort, StartAiHarnessRunInput } from "../../../src/services/editorialHarness/ports.js";
import type { EventBrokerPublisher } from "../../../src/services/eventing/broker.js";
import { EventOutboxDispatcher, type EventOutboxRepository } from "../../../src/services/eventing/outbox.js";
import { buildPipelineTrace } from "../../../src/services/pipelineTrace.js";
import { withPipelineRunTrace } from "../../../src/infrastructure/observability/pipelineRunTracing.js";
import {
  getTelemetryRuntimeStatus,
  resetTelemetryRuntimeForTest,
  shutdownTelemetry,
  startSelectedTelemetryRuntime,
  validateOtelCollectorBackendSelection,
  type ValidatedOtelCollectorSelection,
} from "../../../src/infrastructure/observability/otelCollectorSelection.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const REDACTED_PROMPT_SENTINEL = "DEN14_CONFIDENTIAL_PROMPT_EVIDENCE_DO_NOT_EXPORT";

type OtlpCollectorCapture = {
  baseUrl: string;
  requests: Array<{ path: string; body: Record<string, any> }>;
  close: () => Promise<void>;
};

async function startInProcessOtlpCollector(): Promise<OtlpCollectorCapture> {
  const requests: Array<{ path: string; body: Record<string, any> }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, any> = {};
      try {
        parsed = raw ? (JSON.parse(raw) as Record<string, any>) : {};
      } catch {
        parsed = { rawLength: raw.length };
      }
      requests.push({ path: String(req.url || ""), body: parsed });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ partialSuccess: {} }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function extractExportedSpans(requests: Array<{ path: string; body: Record<string, any> }>) {
  const spans: Array<{
    name: string;
    traceId: string;
    spanId: string;
    parentSpanId: string | null;
    attributes: Record<string, unknown>;
  }> = [];
  for (const req of requests) {
    const resourceSpans = Array.isArray(req.body?.resourceSpans) ? req.body.resourceSpans : [];
    for (const rs of resourceSpans) {
      const scopeSpans = Array.isArray(rs?.scopeSpans) ? rs.scopeSpans : [];
      for (const ss of scopeSpans) {
        const rawSpans = Array.isArray(ss?.spans) ? ss.spans : [];
        for (const sp of rawSpans) {
          const attrs: Record<string, unknown> = {};
          for (const entry of Array.isArray(sp?.attributes) ? sp.attributes : []) {
            const valObj = entry?.value ?? {};
            attrs[String(entry?.key || "")] =
              valObj.stringValue ?? valObj.intValue ?? valObj.doubleValue ?? valObj.boolValue ?? null;
          }
          spans.push({
            name: String(sp?.name || ""),
            traceId: String(sp?.traceId || ""),
            spanId: String(sp?.spanId || ""),
            parentSpanId: sp?.parentSpanId ? String(sp.parentSpanId) : null,
            attributes: attrs,
          });
        }
      }
    }
  }
  return spans;
}

type Den14WorldState = {
  collectorValuesYaml: string;
  selection: ValidatedOtelCollectorSelection | null;
  exportedRawJson: string;
  exportedSpans: ReturnType<typeof extractExportedSpans>;
  ledgerStartInputs: StartAiHarnessRunInput[];
  dispatchedOutboxHeaders: Record<string, string>;
  pipelineTraceReadModel: ReturnType<typeof buildPipelineTrace> | null;
  invalidEnvs: Array<{ label: string; env: Record<string, string | undefined> }>;
  rejectionErrors: Array<{ label: string; code: string; message: string }>;
  activeStateMutatedOnFailure: boolean;
  firstStartReceipt: { started: boolean; registrationCount: number; fingerprint: string } | null;
  secondStartReceipt: { started: boolean; registrationCount: number; fingerprint: string } | null;
};

const states = new WeakMap<DenAcceptanceWorld, Den14WorldState>();

function getState(world: DenAcceptanceWorld): Den14WorldState {
  const existing = states.get(world);
  if (existing) return existing;
  const created: Den14WorldState = {
    collectorValuesYaml: "",
    selection: null,
    exportedRawJson: "",
    exportedSpans: [],
    ledgerStartInputs: [],
    dispatchedOutboxHeaders: {},
    pipelineTraceReadModel: null,
    invalidEnvs: [],
    rejectionErrors: [],
    activeStateMutatedOnFailure: false,
    firstStartReceipt: null,
    secondStartReceipt: null,
  };
  states.set(world, created);
  return created;
}

Given(
  "the OpenTelemetry collector values manifest and an OTLP\\/HTTP trace receiver configured for otel-collector-tempo and grafana-tempo",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    const collectorValuesPath = path.join(REPO_ROOT, "k8s", "observability", "values", "otel-collector.yaml");
    assert.ok(fs.existsSync(collectorValuesPath), "Expected k8s/observability/values/otel-collector.yaml to exist");
    state.collectorValuesYaml = fs.readFileSync(collectorValuesPath, "utf8");
    assert.ok(state.collectorValuesYaml.includes("otlp_http/tempo"));
    assert.ok(state.collectorValuesYaml.includes("attributes/redact_spans"));
  },
);

When(
  "a traced pipeline run dispatches a transactional outbox event and executes an editorial harness recommendation",
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    await resetTelemetryRuntimeForTest();
    const collector = await startInProcessOtlpCollector();

    try {
      const envInput: Record<string, string> = {
        NODE_ENV: "test",
        OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
        OTEL_TRACE_BACKEND: "grafana-tempo",
        OTEL_SERVICE_NAME: "daily-ev-news-agent",
        OTEL_EXPORTER_OTLP_ENDPOINT: collector.baseUrl,
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        OTEL_TRACES_SAMPLER: "always_on",
        OTEL_TRACES_SAMPLER_ARG: "1",
      };
      state.selection = validateOtelCollectorBackendSelection(envInput);
      const startReceipt = await startSelectedTelemetryRuntime(envInput);
      assert.equal(startReceipt.enabled, true, "Expected selected OpenTelemetry runtime to start");

      const ledgerId = "harness-ledger-den14-001";
      const outboxEventId = "ingest_runden14_evt_00000001";
      const pipelineRunId = "run-den14-correlated-001";

      const ledger: EditorialHarnessLedgerPort = {
        startRun: async (input) => {
          state.ledgerStartInputs.push(input);
          return { id: ledgerId, startedAt: new Date("2026-12-30T21:00:00.000Z") };
        },
        appendStep: async () => undefined,
        completeRun: async () => undefined,
        failRun: async () => undefined,
        recordEvaluation: async () => undefined,
      };

      const gateway: Pick<LlmGatewayPort, "executeTask"> = {
        executeTask: async (_req: LlmGatewayTaskRequest): Promise<LlmGatewayTaskResponse> => ({
          provider: "local",
          endpointUrl: "http://llm.internal",
          model: "qwen-editorial-v1",
          durationMs: 14,
          request: {},
          response: {},
          content: JSON.stringify({
            decision: "review",
            headline: "EV charging grid telemetry update",
            summary: "The supplied source reports an EV charging grid telemetry update.",
            rationale: "Relevant EV infrastructure update requiring human review.",
            evidenceQuotes: ["EV charging grid telemetry update"],
            citedSourceUrls: ["https://example.com/ev-charging-telemetry"],
            confidence: 0.89,
          }),
          reasoning: null,
          task: {
            id: EDITORIAL_RECOMMENDATION_TASK_ID,
            toolMode: "none",
            allowedToolNames: [],
          },
        }),
      };

      // Exercise the real EventOutboxDispatcher.dispatchOnce() path inside the active pipeline trace
      const outboxRepo = {
        claimBatch: async () => [
          {
            eventId: outboxEventId,
            idempotencyKey: `idem-${outboxEventId}`,
            topic: "ingestion.completed",
            key: pipelineRunId,
            aggregateId: pipelineRunId,
            correlationId: pipelineRunId,
            version: 1,
            occurredAt: "2026-12-30T21:00:00.000Z",
            source: "pipeline.ingestion",
            payload: { runId: pipelineRunId },
            attempts: 1,
          },
        ],
        markDispatched: async () => ({ dispatchedAt: "2026-12-30T21:00:01.000Z" }),
        upsertConsumerOffset: async () => undefined,
        recordDispatchRun: async () => undefined,
      } as unknown as EventOutboxRepository;

      const broker: EventBrokerPublisher = {
        provider: "kafka",
        connect: async () => undefined,
        checkReadiness: async () => undefined,
        publish: async (message) => {
          state.dispatchedOutboxHeaders = { ...(message.headers ?? {}) };
        },
        close: async () => undefined,
      };

      const dispatcher = new EventOutboxDispatcher(outboxRepo, broker, {
        enabled: true,
        consumerId: "den14-bdd-dispatcher",
      });

      await withPipelineRunTrace({ runId: pipelineRunId, trigger: "manual", correlationId: pipelineRunId }, async () => {
        const dispatchOutcome = await dispatcher.dispatchOnce();
        assert.equal(dispatchOutcome.dispatched, 1, "Expected EventOutboxDispatcher to dispatch 1 event");

        const harnessService = new EditorialRecommendationService(gateway, { provider: "local" }, ledger);
        await harnessService.recommend({
          articleId: "000000000000000000000014",
          pipelineRunId,
          correlationId: pipelineRunId,
          title: "EV charging grid telemetry update",
          summary: `The supplied source reports an EV charging grid telemetry update. (${REDACTED_PROMPT_SENTINEL})`,
          url: "https://example.com/ev-charging-telemetry",
          topic: "CHARGING",
          language: "en",
        });

        return { status: "success" };
      });

      await shutdownTelemetry();
      state.exportedRawJson = JSON.stringify(collector.requests);
      state.exportedSpans = extractExportedSpans(collector.requests);

      const recordedHarnessInput = state.ledgerStartInputs[0];
      state.pipelineTraceReadModel = buildPipelineTrace({
        run: {
          _id: pipelineRunId,
          trigger: "manual",
          status: "success",
          startedAt: new Date("2026-12-30T21:00:00.000Z"),
          finishedAt: new Date("2026-12-30T21:00:02.000Z"),
          durationMs: 2000,
          correlationId: pipelineRunId,
          traceId: recordedHarnessInput?.traceId ?? null,
        },
        logs: [],
        aiRuns: [
          {
            id: ledgerId,
            taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
            taskVersion: 1,
            policyVersion: 1,
            pipelineRunId,
            correlationId: pipelineRunId,
            traceId: recordedHarnessInput?.traceId ?? null,
            spanId: recordedHarnessInput?.spanId ?? null,
            status: "completed",
            provider: "local",
            model: "qwen-editorial-v1",
            durationMs: 18,
          },
        ],
      });
    } finally {
      await resetTelemetryRuntimeForTest();
      await collector.close();
    }
  },
);

Then(
  "exported spans for pipeline, outbox dispatch, and harness recommendation share one W3C traceId with correlated domain IDs",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.selection, "Expected validated collector/backend selection");
    assert.equal(state.selection.collectorProfile, "otel-collector-tempo");
    assert.equal(state.selection.traceBackend, "grafana-tempo");

    const pipelineSpan = state.exportedSpans.find((s) => s.name === "pipeline.run");
    const outboxSpan = state.exportedSpans.find((s) => s.name === "outbox.dispatch");
    const harnessSpan = state.exportedSpans.find((s) => s.name === "editorial_harness.recommend");

    assert.ok(pipelineSpan, "Expected exported pipeline.run span");
    assert.ok(outboxSpan, "Expected exported outbox.dispatch span");
    assert.ok(harnessSpan, "Expected exported editorial_harness.recommend span");

    assert.equal(outboxSpan.traceId, pipelineSpan.traceId);
    assert.equal(harnessSpan.traceId, pipelineSpan.traceId);
    assert.equal(outboxSpan.parentSpanId, pipelineSpan.spanId);
    assert.equal(harnessSpan.parentSpanId, pipelineSpan.spanId);
    assert.equal(pipelineSpan.attributes["pipeline.run_id"], "run-den14-correlated-001");
    assert.equal(outboxSpan.attributes["outbox.event_id"], "ingest_runden14_evt_00000001");
    assert.equal(outboxSpan.attributes["outbox.correlation_id"], "run-den14-correlated-001");
    assert.equal(harnessSpan.attributes["harness.ledger_id"], "harness-ledger-den14-001");
    assert.equal(harnessSpan.attributes["pipeline.run_id"], "run-den14-correlated-001");
  },
);

Then(
  "broker headers carry W3C traceparent while harness ledger records and trace read models expose traceId without leaking prompts",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    const pipelineSpan = state.exportedSpans.find((s) => s.name === "pipeline.run");
    assert.ok(pipelineSpan);

    assert.match(
      String(state.dispatchedOutboxHeaders.traceparent || ""),
      new RegExp(`^00-${pipelineSpan.traceId}-[0-9a-f]{16}-01$`),
    );
    assert.equal(state.ledgerStartInputs[0]?.traceId, pipelineSpan.traceId);
    assert.equal(state.pipelineTraceReadModel?.aiRuns[0]?.traceId, pipelineSpan.traceId);
    assert.ok(!state.exportedRawJson.includes(REDACTED_PROMPT_SENTINEL), "Exported OTLP spans must not leak prompt text");
  },
);

Given(
  "OpenTelemetry runtime configurations with unsupported profiles, unapproved backends, embedded credentials, out-of-range samplers, or insecure production HTTP endpoints",
  async function () {
    const state = getState(this as DenAcceptanceWorld);
    await resetTelemetryRuntimeForTest();
    state.invalidEnvs = [
      {
        label: "unsupported_collector_profile",
        env: {
          NODE_ENV: "development",
          OTEL_COLLECTOR_PROFILE: "zipkin-direct-unapproved",
          OTEL_TRACE_BACKEND: "grafana-tempo",
          OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector.observability-agents.svc.cluster.local:4318",
        },
      },
      {
        label: "unsupported_trace_backend",
        env: {
          NODE_ENV: "development",
          OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
          OTEL_TRACE_BACKEND: "datadog-proprietary",
          OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector.observability-agents.svc.cluster.local:4318",
        },
      },
      {
        label: "embedded_credentials_in_otlp_endpoint",
        env: {
          NODE_ENV: "development",
          OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
          OTEL_TRACE_BACKEND: "grafana-tempo",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://user:secret@collector.example.test:4318",
        },
      },
      {
        label: "sampler_ratio_out_of_range",
        env: {
          NODE_ENV: "development",
          OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
          OTEL_TRACE_BACKEND: "grafana-tempo",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.test:4318",
          OTEL_TRACES_SAMPLER: "parentbased_traceidratio",
          OTEL_TRACES_SAMPLER_ARG: "2.5",
        },
      },
      {
        label: "production_insecure_http_or_loopback_collector",
        env: {
          NODE_ENV: "production",
          OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
          OTEL_TRACE_BACKEND: "grafana-tempo",
          OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.public.example.test:4318",
        },
      },
    ];
    state.rejectionErrors = [];
    state.activeStateMutatedOnFailure = false;
  },
);

When("telemetry selection and runtime startup validate each invalid configuration", async function () {
  const state = getState(this as DenAcceptanceWorld);
  for (const candidate of state.invalidEnvs) {
    try {
      const started = await startSelectedTelemetryRuntime(candidate.env);
      if (started.enabled) state.activeStateMutatedOnFailure = true;
    } catch (error) {
      const err = error as { code?: string; message?: string };
      state.rejectionErrors.push({
        label: candidate.label,
        code: String(err.code || "UNKNOWN"),
        message: String(err.message || error),
      });
    }
  }
});

Then("every invalid configuration is rejected with an explicit OtelCollectorSelectionError code", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.rejectionErrors.length, state.invalidEnvs.length);
  const codes = state.rejectionErrors.map((e) => e.code);
  assert.ok(codes.includes("INVALID_OTEL_COLLECTOR_PROFILE"));
  assert.ok(codes.includes("INVALID_OTEL_TRACE_BACKEND"));
  assert.ok(codes.includes("INVALID_OTEL_EXPORTER_ENDPOINT"));
  assert.ok(codes.includes("INVALID_OTEL_SAMPLER_ARG"));
  assert.ok(codes.includes("INSECURE_PRODUCTION_OTEL_ENDPOINT"));
});

Then("no partial telemetry SDK registration or state mutation occurs", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.activeStateMutatedOnFailure, false);
  const status = getTelemetryRuntimeStatus();
  assert.equal(status.enabled, false);
  assert.equal(status.registrationCount, 0);
  assert.equal(status.selection, null);
});

Given("the selected OpenTelemetry runtime has already been started with a valid collector configuration", async function () {
  const state = getState(this as DenAcceptanceWorld);
  await resetTelemetryRuntimeForTest();
  const envInput: Record<string, string> = {
    NODE_ENV: "test",
    OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
    OTEL_TRACE_BACKEND: "grafana-tempo",
    OTEL_SERVICE_NAME: "daily-ev-news-agent",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector.observability-agents.svc.cluster.local:4318",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    OTEL_TRACES_SAMPLER: "parentbased_traceidratio",
    OTEL_TRACES_SAMPLER_ARG: "0.25",
  };
  const receipt = await startSelectedTelemetryRuntime(envInput);
  state.firstStartReceipt = {
    started: receipt.enabled,
    registrationCount: receipt.registrationCount,
    fingerprint: receipt.selectionFingerprint,
  };
});

When("telemetry startup is invoked again with the exact same configuration", async function () {
  const state = getState(this as DenAcceptanceWorld);
  const envInput: Record<string, string> = {
    NODE_ENV: "test",
    OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
    OTEL_TRACE_BACKEND: "grafana-tempo",
    OTEL_SERVICE_NAME: "daily-ev-news-agent",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector.observability-agents.svc.cluster.local:4318",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    OTEL_TRACES_SAMPLER: "parentbased_traceidratio",
    OTEL_TRACES_SAMPLER_ARG: "0.25",
  };
  const receipt = await startSelectedTelemetryRuntime(envInput);
  state.secondStartReceipt = {
    started: receipt.enabled,
    registrationCount: receipt.registrationCount,
    fingerprint: receipt.selectionFingerprint,
  };
  await resetTelemetryRuntimeForTest();
});

Then(
  "the runtime preserves a single SDK registration with an identical selection fingerprint and no duplicate provider",
  function () {
    const state = getState(this as DenAcceptanceWorld);
    assert.ok(state.firstStartReceipt);
    assert.ok(state.secondStartReceipt);
    assert.equal(state.firstStartReceipt.started, true);
    assert.equal(state.secondStartReceipt.started, true);
    assert.equal(state.firstStartReceipt.registrationCount, 1);
    assert.equal(state.secondStartReceipt.registrationCount, 1);
    assert.equal(state.secondStartReceipt.fingerprint, state.firstStartReceipt.fingerprint);
  },
);
