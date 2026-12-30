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
import { buildPipelineTrace } from "../../../src/services/pipelineTrace.js";
import { withPipelineRunTrace } from "../../../src/infrastructure/observability/pipelineRunTracing.js";
import {
  resetTelemetryRuntimeForTest,
  shutdownTelemetry,
  startSelectedTelemetryRuntime,
  validateOtelCollectorBackendSelection,
  withOutboxDispatchTrace,
  type ValidatedOtelCollectorSelection,
} from "../../../src/infrastructure/observability/otelCollectorSelection.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");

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

Given(/^the repository COPUR\/daily-ev-news-agent at main$/, function () {
  const state = getState(this as DenAcceptanceWorld);
  const collectorValuesPath = path.join(REPO_ROOT, "k8s", "observability", "values", "otel-collector.yaml");
  assert.ok(fs.existsSync(collectorValuesPath), "Expected k8s/observability/values/otel-collector.yaml to exist");
  state.collectorValuesYaml = fs.readFileSync(collectorValuesPath, "utf8");
});

When(
  /^the change for "\[HARN-009\] Select OpenTelemetry collector\/backend" is applied$/,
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

      await withPipelineRunTrace({ runId: pipelineRunId, trigger: "manual" }, async () => {
        await withOutboxDispatchTrace(
          {
            eventId: outboxEventId,
            topic: "ingestion.completed",
            aggregateId: pipelineRunId,
            correlationId: pipelineRunId,
            provider: "kafka",
            source: "pipeline.ingestion",
          },
          async ({ traceHeaders }) => {
            state.dispatchedOutboxHeaders = traceHeaders;
          },
        );

        const harnessService = new EditorialRecommendationService(gateway, { provider: "local" }, ledger);
        await harnessService.recommend({
          articleId: "000000000000000000000014",
          pipelineRunId,
          correlationId: pipelineRunId,
          title: "EV charging grid telemetry update",
          summary: "The supplied source reports an EV charging grid telemetry update.",
          url: "https://example.com/ev-charging-telemetry",
          topic: "CHARGING",
          language: "en",
        });

        return { status: "success" };
      });

      await shutdownTelemetry();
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

Then("the acceptance checks for DEN-14 pass and a pull request to main is opened", function () {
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

  // All three exported spans share one correlated W3C traceId and carry pipeline, outbox, and harness ledger IDs
  assert.equal(outboxSpan.traceId, pipelineSpan.traceId);
  assert.equal(harnessSpan.traceId, pipelineSpan.traceId);
  assert.equal(pipelineSpan.attributes["pipeline.run_id"], "run-den14-correlated-001");
  assert.equal(outboxSpan.attributes["outbox.event_id"], "ingest_runden14_evt_00000001");
  assert.equal(outboxSpan.attributes["outbox.correlation_id"], "run-den14-correlated-001");
  assert.equal(harnessSpan.attributes["harness.ledger_id"], "harness-ledger-den14-001");
  assert.equal(harnessSpan.attributes["pipeline.run_id"], "run-den14-correlated-001");

  // W3C traceparent header injected on outbox dispatch and traceId/spanId persisted in harness ledger & trace view
  assert.match(String(state.dispatchedOutboxHeaders.traceparent || ""), new RegExp(`^00-${pipelineSpan.traceId}-[0-9a-f]{16}-01$`));
  assert.equal(state.ledgerStartInputs[0]?.traceId, pipelineSpan.traceId);
  assert.equal(state.pipelineTraceReadModel?.aiRuns[0]?.traceId, pipelineSpan.traceId);

  // Collector manifest preserves payload-blind redaction while keeping correlation attributes
  assert.ok(state.collectorValuesYaml.includes("otlp_http/tempo"));
  assert.ok(state.collectorValuesYaml.includes("attributes/redact_spans"));
});

Given(
  /^an input that violates the rules of "\[HARN-009\] Select OpenTelemetry collector\/backend"$/,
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

When("the change handles that input", async function () {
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

Then("it is rejected with an explicit error and no partial state is written", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.equal(state.rejectionErrors.length, state.invalidEnvs.length);
  assert.equal(state.activeStateMutatedOnFailure, false);
  const codes = state.rejectionErrors.map((e) => e.code);
  assert.ok(codes.includes("INVALID_OTEL_COLLECTOR_PROFILE"));
  assert.ok(codes.includes("INVALID_OTEL_TRACE_BACKEND"));
  assert.ok(codes.includes("INVALID_OTEL_EXPORTER_ENDPOINT"));
  assert.ok(codes.includes("INVALID_OTEL_SAMPLER_ARG"));
  assert.ok(codes.includes("INSECURE_PRODUCTION_OTEL_ENDPOINT"));
});

Given("the change for DEN-14 was already applied", async function () {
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

When("the same operation runs again", async function () {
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

Then("the result is unchanged and no duplicate record, file or pull request is created", function () {
  const state = getState(this as DenAcceptanceWorld);
  assert.ok(state.firstStartReceipt);
  assert.ok(state.secondStartReceipt);
  assert.equal(state.firstStartReceipt.started, true);
  assert.equal(state.secondStartReceipt.started, true);
  assert.equal(state.firstStartReceipt.registrationCount, 1);
  assert.equal(state.secondStartReceipt.registrationCount, 1);
  assert.equal(state.secondStartReceipt.fingerprint, state.firstStartReceipt.fingerprint);
});
