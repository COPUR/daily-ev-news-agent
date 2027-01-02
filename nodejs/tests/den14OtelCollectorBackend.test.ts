import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LlmGatewayPort, LlmGatewayTaskRequest, LlmGatewayTaskResponse } from "../src/services/llmGateway/index.js";
import { EDITORIAL_RECOMMENDATION_TASK_ID } from "../src/services/editorialHarness/contracts.js";
import { EditorialRecommendationService } from "../src/services/editorialHarness/service.js";
import type { EditorialHarnessLedgerPort, StartAiHarnessRunInput } from "../src/services/editorialHarness/ports.js";
import { buildPipelineTrace } from "../src/services/pipelineTrace.js";
import { withPipelineRunTrace } from "../src/infrastructure/observability/pipelineRunTracing.js";
import { productionSecurityConfigurationErrors } from "../src/security/runtimeSecurity.js";
import {
  OtelCollectorSelectionError,
  getTelemetryRuntimeStatus,
  injectActiveTraceHeaders,
  isTelemetryEnabled,
  resetTelemetryRuntimeForTest,
  shutdownTelemetry,
  startSelectedTelemetryRuntime,
  validateOtelCollectorBackendSelection,
  withEditorialHarnessTrace,
  withOutboxDispatchTrace,
} from "../src/infrastructure/observability/otelCollectorSelection.js";
import type { EventBrokerPublisher } from "../src/services/eventing/broker.js";
import { EventOutboxDispatcher, type EventOutboxRepository } from "../src/services/eventing/outbox.js";

async function createMockOtlpCollector() {
  const payloads: Array<{ url: string; headers: http.IncomingHttpHeaders; body: Record<string, any> }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, any> = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = { nonJsonBytes: raw.length };
      }
      payloads.push({ url: String(req.url || ""), headers: req.headers, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ partialSuccess: {} }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    payloads,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function collectJsonSpans(payloads: Array<{ body: Record<string, any> }>) {
  const spans: Array<{
    name: string;
    traceId: string;
    spanId: string;
    parentSpanId: string | null;
    attributes: Record<string, unknown>;
  }> = [];
  for (const item of payloads) {
    for (const rs of item.body?.resourceSpans ?? []) {
      for (const ss of rs?.scopeSpans ?? []) {
        for (const sp of ss?.spans ?? []) {
          const attributes: Record<string, unknown> = {};
          for (const attr of sp?.attributes ?? []) {
            const v = attr?.value ?? {};
            attributes[String(attr?.key || "")] =
              v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue ?? null;
          }
          spans.push({
            name: String(sp?.name || ""),
            traceId: String(sp?.traceId || ""),
            spanId: String(sp?.spanId || ""),
            parentSpanId: sp?.parentSpanId ? String(sp.parentSpanId) : null,
            attributes,
          });
        }
      }
    }
  }
  return spans;
}

describe("DEN-14 / HARN-009 OpenTelemetry collector & backend selection and trace correlation", () => {
  afterEach(async () => {
    await resetTelemetryRuntimeForTest();
  });

  it("validates the selected otel-collector-tempo profile and disabled profile deterministically", () => {
    const selected = validateOtelCollectorBackendSelection({
      NODE_ENV: "development",
      OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
      OTEL_TRACE_BACKEND: "grafana-tempo",
      OTEL_SERVICE_NAME: "daily-ev-news-agent",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector.observability-agents.svc.cluster.local:4318",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
      OTEL_TRACES_SAMPLER: "parentbased_traceidratio",
      OTEL_TRACES_SAMPLER_ARG: "0.25",
    });

    expect(selected).toMatchObject({
      enabled: true,
      collectorProfile: "otel-collector-tempo",
      traceBackend: "grafana-tempo",
      serviceName: "daily-ev-news-agent",
      tracesEndpoint: "http://otel-collector.observability-agents.svc.cluster.local:4318/v1/traces",
      protocol: "http/protobuf",
      sampler: "parentbased_traceidratio",
      samplerArg: 0.25,
    });

    const disabledWhenNoEndpoint = validateOtelCollectorBackendSelection({
      NODE_ENV: "development",
      OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
      OTEL_TRACE_BACKEND: "grafana-tempo",
      OTEL_EXPORTER_OTLP_ENDPOINT: "",
    });
    expect(disabledWhenNoEndpoint.enabled).toBe(false);

    const explicitlyDisabled = validateOtelCollectorBackendSelection({
      NODE_ENV: "development",
      OTEL_SDK_DISABLED: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector.observability-agents.svc.cluster.local:4318",
    });
    expect(explicitlyDisabled.enabled).toBe(false);
  });

  it("fails closed with explicit error codes on invalid collector profile, backend, protocol, sampler, or endpoint", () => {
    expect(() =>
      validateOtelCollectorBackendSelection({
        OTEL_COLLECTOR_PROFILE: "jaeger-all-in-one",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector.observability-agents.svc.cluster.local:4318",
      }),
    ).toThrowError(expect.objectContaining({ name: "OtelCollectorSelectionError", code: "INVALID_OTEL_COLLECTOR_PROFILE" }));

    expect(() =>
      validateOtelCollectorBackendSelection({
        OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
        OTEL_TRACE_BACKEND: "xray-direct",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector.observability-agents.svc.cluster.local:4318",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_OTEL_TRACE_BACKEND" }));

    expect(() =>
      validateOtelCollectorBackendSelection({
        OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
        OTEL_TRACE_BACKEND: "grafana-tempo",
        OTEL_EXPORTER_OTLP_PROTOCOL: "grpc-insecure-custom",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector.observability-agents.svc.cluster.local:4318",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_OTEL_EXPORTER_PROTOCOL" }));

    expect(() =>
      validateOtelCollectorBackendSelection({
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://token:secret@collector.example.test:4318",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_OTEL_EXPORTER_ENDPOINT" }));

    expect(() =>
      validateOtelCollectorBackendSelection({
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.test:4318/v1/traces?api_key=leak",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_OTEL_EXPORTER_ENDPOINT" }));

    expect(() =>
      validateOtelCollectorBackendSelection({
        OTEL_EXPORTER_OTLP_ENDPOINT: "ftp://collector.example.test:4318",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_OTEL_EXPORTER_ENDPOINT" }));

    expect(() =>
      validateOtelCollectorBackendSelection({
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.test:4318",
        OTEL_TRACES_SAMPLER: "parentbased_traceidratio",
        OTEL_TRACES_SAMPLER_ARG: "-0.1",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_OTEL_SAMPLER_ARG" }));

    expect(() =>
      validateOtelCollectorBackendSelection({
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.test:4318",
        OTEL_TRACES_SAMPLER: "unknown_sampler",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_OTEL_SAMPLER" }));

    expect(() =>
      validateOtelCollectorBackendSelection({
        NODE_ENV: "production",
        OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
        OTEL_TRACE_BACKEND: "grafana-tempo",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
      }),
    ).toThrowError(expect.objectContaining({ code: "INSECURE_PRODUCTION_OTEL_ENDPOINT" }));

    expect(() =>
      validateOtelCollectorBackendSelection({
        NODE_ENV: "production",
        OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
        OTEL_TRACE_BACKEND: "grafana-tempo",
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.external.example.test:4318",
      }),
    ).toThrowError(expect.objectContaining({ code: "INSECURE_PRODUCTION_OTEL_ENDPOINT" }));

    // In-cluster Kubernetes Collector ClusterIP over HTTPS or approved observability-agents cluster DNS
    const prodClusterHttps = validateOtelCollectorBackendSelection({
      NODE_ENV: "production",
      OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
      OTEL_TRACE_BACKEND: "grafana-tempo",
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel-collector.observability-agents.svc.cluster.local:4318",
    });
    expect(prodClusterHttps.enabled).toBe(true);
  });

  it("exports correlated traces linking pipeline run IDs, outbox event IDs, and harness ledger IDs without leaking prompts", async () => {
    const collector = await createMockOtlpCollector();
    try {
      const envConfig = {
        NODE_ENV: "test",
        OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
        OTEL_TRACE_BACKEND: "grafana-tempo",
        OTEL_SERVICE_NAME: "daily-ev-news-agent",
        OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint,
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        OTEL_TRACES_SAMPLER: "always_on",
        OTEL_TRACES_SAMPLER_ARG: "1",
      };

      const started = await startSelectedTelemetryRuntime(envConfig);
      expect(started.enabled).toBe(true);
      expect(started.registrationCount).toBe(1);

      // Idempotent second start does not register duplicate SDK instances
      const startedAgain = await startSelectedTelemetryRuntime(envConfig);
      expect(startedAgain.registrationCount).toBe(1);
      expect(startedAgain.selectionFingerprint).toBe(started.selectionFingerprint);

      const capturedLedgerInputs: StartAiHarnessRunInput[] = [];
      const ledger: EditorialHarnessLedgerPort = {
        startRun: vi.fn(async (input: StartAiHarnessRunInput) => {
          capturedLedgerInputs.push(input);
          return { id: "ledger-run-777", startedAt: new Date("2026-12-30T21:10:00.000Z") };
        }),
        appendStep: vi.fn(async () => undefined),
        completeRun: vi.fn(async () => undefined),
        failRun: vi.fn(async () => undefined),
        recordEvaluation: vi.fn(async () => undefined),
      };

      const secretLikePromptMarker = "SENSITIVE_ARTICLE_EVIDENCE_MARKER_DO_NOT_EXPORT";
      const gateway: Pick<LlmGatewayPort, "executeTask"> = {
        executeTask: vi.fn(async (_req: LlmGatewayTaskRequest): Promise<LlmGatewayTaskResponse> => ({
          provider: "local",
          endpointUrl: "http://llm.internal",
          model: "editorial-local-v1",
          durationMs: 11,
          request: {},
          response: {},
          content: JSON.stringify({
            decision: "draft",
            headline: "Megawatt EV charging network expansion",
            summary: "The source confirms a megawatt EV charging network expansion.",
            rationale: "High-signal EV charging infrastructure milestone.",
            evidenceQuotes: ["megawatt EV charging network expansion"],
            citedSourceUrls: ["https://example.com/megawatt-ev-charging"],
            confidence: 0.92,
          }),
          reasoning: null,
          task: {
            id: EDITORIAL_RECOMMENDATION_TASK_ID,
            toolMode: "none",
            allowedToolNames: [],
          },
        })),
      };

      let propagatedHeaders: Record<string, string> = {};
      await withPipelineRunTrace({ runId: "pipe-run-777", trigger: "scheduled", correlationId: "pipe-run-777" }, async () => {
        await withOutboxDispatchTrace(
          {
            eventId: "outbox-evt-777",
            topic: "news.raw.ingested",
            aggregateId: "pipe-run-777",
            correlationId: "pipe-run-777",
            provider: "kafka",
            source: "pipeline.ingestion",
          },
          async ({ traceHeaders }) => {
            propagatedHeaders = traceHeaders;
          },
        );

        const service = new EditorialRecommendationService(gateway, { provider: "local" }, ledger);
        await service.recommend({
          articleId: "000000000000000000000077",
          pipelineRunId: "pipe-run-777",
          correlationId: "pipe-run-777",
          title: "Megawatt EV charging network expansion",
          summary: `The source confirms a megawatt EV charging network expansion. (${secretLikePromptMarker})`,
          url: "https://example.com/megawatt-ev-charging",
          topic: "CHARGING",
          language: "en",
        });

        return { status: "success" };
      });

      await shutdownTelemetry();
      expect(getTelemetryRuntimeStatus().enabled).toBe(false);

      const spans = collectJsonSpans(collector.payloads);
      const pipelineSpan = spans.find((s) => s.name === "pipeline.run");
      const outboxSpan = spans.find((s) => s.name === "outbox.dispatch");
      const harnessSpan = spans.find((s) => s.name === "editorial_harness.recommend");

      expect(pipelineSpan).toBeDefined();
      expect(outboxSpan).toBeDefined();
      expect(harnessSpan).toBeDefined();

      expect(outboxSpan?.traceId).toBe(pipelineSpan?.traceId);
      expect(harnessSpan?.traceId).toBe(pipelineSpan?.traceId);
      expect(outboxSpan?.parentSpanId).toBe(pipelineSpan?.spanId);
      expect(harnessSpan?.parentSpanId).toBe(pipelineSpan?.spanId);

      expect(pipelineSpan?.attributes).toMatchObject({
        "pipeline.run_id": "pipe-run-777",
        "pipeline.correlation_id": "pipe-run-777",
        "pipeline.trigger": "scheduled",
        "pipeline.status": "success",
      });
      expect(outboxSpan?.attributes).toMatchObject({
        "outbox.event_id": "outbox-evt-777",
        "outbox.topic": "news.raw.ingested",
        "outbox.aggregate_id": "pipe-run-777",
        "outbox.correlation_id": "pipe-run-777",
        "messaging.system": "kafka",
      });
      expect(harnessSpan?.attributes).toMatchObject({
        "harness.ledger_id": "ledger-run-777",
        "harness.task_id": EDITORIAL_RECOMMENDATION_TASK_ID,
        "harness.correlation_id": "pipe-run-777",
        "pipeline.run_id": "pipe-run-777",
        "harness.status": "completed",
      });

      // Zero prompt/article body leakage into exported OTLP payload
      expect(JSON.stringify(collector.payloads)).not.toContain(secretLikePromptMarker);

      // W3C traceparent propagated into outbox broker headers
      expect(propagatedHeaders.traceparent).toMatch(new RegExp(`^00-${pipelineSpan?.traceId}-[0-9a-f]{16}-01$`));

      // Harness ledger startRun received correlated traceId & spanId
      expect(capturedLedgerInputs[0]).toMatchObject({
        pipelineRunId: "pipe-run-777",
        correlationId: "pipe-run-777",
        traceId: pipelineSpan?.traceId,
      });
      expect(capturedLedgerInputs[0]?.spanId).toMatch(/^[0-9a-f]{16}$/);

      // Domain trace explorer read model exposes traceId and spanId on aiRuns
      const traceView = buildPipelineTrace({
        run: {
          _id: "pipe-run-777",
          status: "success",
          trigger: "scheduled",
          correlationId: "pipe-run-777",
          traceId: pipelineSpan?.traceId,
        },
        logs: [],
        aiRuns: [
          {
            id: "ledger-run-777",
            taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
            taskVersion: 1,
            status: "completed",
            correlationId: "pipe-run-777",
            traceId: capturedLedgerInputs[0]?.traceId,
            spanId: capturedLedgerInputs[0]?.spanId,
          },
        ],
      });
      expect(traceView.aiRuns[0]).toMatchObject({
        id: "ledger-run-777",
        correlationId: "pipe-run-777",
        traceId: pipelineSpan?.traceId,
        spanId: capturedLedgerInputs[0]?.spanId,
      });
    } finally {
      await collector.close();
    }
  });

  it("marks failed outbox and harness spans with error status without leaking raw error text", async () => {
    const collector = await createMockOtlpCollector();
    try {
      await startSelectedTelemetryRuntime({
        NODE_ENV: "test",
        OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
        OTEL_TRACE_BACKEND: "grafana-tempo",
        OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint,
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        OTEL_TRACES_SAMPLER: "always_on",
      });

      await expect(
        withOutboxDispatchTrace(
          {
            eventId: "outbox-fail-1",
            topic: "ingestion.completed",
            aggregateId: "run-fail-1",
            correlationId: "run-fail-1",
            provider: "rabbitmq",
          },
          async () => {
            throw new Error("broker_secret_password_failure_detail");
          },
        ),
      ).rejects.toThrow("broker_secret_password_failure_detail");

      await expect(
        withEditorialHarnessTrace(
          {
            taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
            taskVersion: 1,
            correlationId: "run-fail-1",
            pipelineRunId: "run-fail-1",
            provider: "local",
          },
          async (spanControl) => {
            spanControl.setLedgerId("ledger-fail-1");
            spanControl.setOutcomeStatus("blocked", "editorial_output_blocked");
            throw new Error("sensitive_output_violation_content");
          },
        ),
      ).rejects.toThrow("sensitive_output_violation_content");

      await shutdownTelemetry();
      const rawExport = JSON.stringify(collector.payloads);
      expect(rawExport).not.toContain("broker_secret_password_failure_detail");
      expect(rawExport).not.toContain("sensitive_output_violation_content");

      const spans = collectJsonSpans(collector.payloads);
      expect(spans.find((s) => s.name === "outbox.dispatch")?.attributes["outbox.status"]).toBe("failed");
      expect(spans.find((s) => s.name === "editorial_harness.recommend")?.attributes).toMatchObject({
        "harness.ledger_id": "ledger-fail-1",
        "harness.status": "blocked",
        "harness.error_code": "editorial_output_blocked",
      });
    } finally {
      await collector.close();
    }
  });

  it("injects empty headers safely when no active span exists and validates production runtime security", () => {
    const headers = injectActiveTraceHeaders({ existing: "header-1" });
    expect(headers).toEqual({ existing: "header-1" });

    const baseProd = {
      NODE_ENV: "production",
      APP_PORT: 8000,
      INTERNAL_METRICS_ENABLED: true,
      INTERNAL_METRICS_HOST: "0.0.0.0",
      INTERNAL_METRICS_PORT: 9090,
      OAUTH2_DPOP_ENABLED: true,
      OAUTH2_PUBLIC_ORIGIN: "https://api.example.test",
      OAUTH2_ISSUER_URL: "https://identity.example.test/realms/news",
      OAUTH2_AUDIENCE: "daily-ev-api",
      OAUTH2_JWKS_URI: "https://identity.example.test/realms/news/protocol/openid-connect/certs",
      OAUTH2_REQUIRED_SCOPES: ["news:read"],
      CORS_ALLOWED_ORIGINS: ["https://news.example.test"],
      APP_TRUST_PROXY_CIDRS: ["10.42.7.19/32"],
      SERVE_DASHBOARD_STATIC: false,
      MONGODB_URI:
        "mongodb://news_user:secret@mongo-0.example.test:27017,mongo-1.example.test:27017,mongo-2.example.test:27017/news?replicaSet=rs0&tls=true&w=majority&journal=true",
      INTERNAL_AUTH_USERNAME: "platform-admin",
      INTERNAL_AUTH_PASSWORD_HASH: `scrypt$${Buffer.alloc(16, 1).toString("base64")}$${Buffer.alloc(64, 2).toString("base64")}`,
      INTERNAL_AUTH_JWT_SECRET: Buffer.alloc(32, 7).toString("base64"),
      INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: true,
      INTERNAL_AUTH_PASSKEY_ENABLED: true,
      INTERNAL_AUTH_PASSKEY_BOOTSTRAP_ENABLED: false,
      INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS: ["https://news.example.test"],
      RUNTIME_SECRETS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
      RUNTIME_CONFIG_WRITABLE: false,
      SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH: true,
      CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH: true,
      EVENT_OUTBOX_ENABLED: true,
      EVENT_OUTBOX_DISPATCHER_ENABLED: true,
      EVENT_BROKER_PROVIDER: "rabbitmq",
      EVENT_BROKER_ROUTING_MODE: "fixed",
      EVENT_BROKER_GUARDRAIL_MODE: "strict",
      EVENT_BROKER_RABBITMQ_TOPICS: ["*"],
      EVENT_BROKER_KAFKA_TOPICS: [],
      RABBITMQ_URL: "amqps://outbox_app:secret@rabbitmq.example.test:5671/daily-ev",
    };

    const badOtelErrors = productionSecurityConfigurationErrors({
      ...baseProd,
      OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
      OTEL_TRACE_BACKEND: "grafana-tempo",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
    });
    expect(badOtelErrors.some((msg) => msg.includes("OTEL"))).toBe(true);

    const goodOtelErrors = productionSecurityConfigurationErrors({
      ...baseProd,
      OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
      OTEL_TRACE_BACKEND: "grafana-tempo",
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel-collector.observability-agents.svc.cluster.local:4318",
    });
    expect(goodOtelErrors).toEqual([]);
  });

  it("keeps collector Helm values and Tempo search tags aligned with correlated trace attributes", () => {
    const repoRoot = path.resolve(process.cwd(), "..");
    const collectorYaml = fs.readFileSync(
      path.join(repoRoot, "k8s", "observability", "values", "otel-collector.yaml"),
      "utf8",
    );
    const tempoYaml = fs.readFileSync(
      path.join(repoRoot, "k8s", "observability", "values", "tempo.yaml"),
      "utf8",
    );

    expect(collectorYaml).toContain("otlp_http/tempo:");
    expect(collectorYaml).toContain("attributes/redact_spans:");
    expect(collectorYaml).not.toContain("key: pipeline.run_id\n          action: delete");
    expect(collectorYaml).not.toContain("key: outbox.event_id\n          action: delete");
    expect(collectorYaml).not.toContain("key: harness.ledger_id\n          action: delete");
    expect(tempoYaml).toContain("storage:");
    expect(OtelCollectorSelectionError).toBeDefined();
  });

  it("handles blank OTEL env fallbacks cleanly, restores sampler process.env on shutdown, and correlates real EventOutboxDispatcher dispatches", async () => {
    // Blank strings fall back safely to documented defaults (never silently 0% sampling or crash)
    const blankFallback = validateOtelCollectorBackendSelection({
      NODE_ENV: "development",
      OTEL_COLLECTOR_PROFILE: "  ",
      OTEL_TRACE_BACKEND: "",
      OTEL_SERVICE_NAME: "",
      OTEL_EXPORTER_OTLP_PROTOCOL: "",
      OTEL_TRACES_SAMPLER: "",
      OTEL_TRACES_SAMPLER_ARG: "",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://otel-collector.observability-agents.svc.cluster.local:4318/v1/traces",
    });
    expect(blankFallback).toMatchObject({
      enabled: true,
      collectorProfile: "otel-collector-tempo",
      traceBackend: "grafana-tempo",
      serviceName: "daily-ev-news-agent",
      protocol: "http/protobuf",
      sampler: "parentbased_traceidratio",
      samplerArg: 0.25,
      baseEndpoint: "http://otel-collector.observability-agents.svc.cluster.local:4318",
      tracesEndpoint: "http://otel-collector.observability-agents.svc.cluster.local:4318/v1/traces",
    });

    // Rejects mismatched profile/backend, invalid serviceName, malformed URL, and IPv6 loopback in production
    expect(() =>
      validateOtelCollectorBackendSelection({
        OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
        OTEL_TRACE_BACKEND: "none",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_OTEL_TRACE_BACKEND" }));

    expect(() =>
      validateOtelCollectorBackendSelection({
        OTEL_SERVICE_NAME: "x",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_OTEL_SERVICE_NAME" }));

    expect(() =>
      validateOtelCollectorBackendSelection({
        OTEL_EXPORTER_OTLP_ENDPOINT: "not a url",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_OTEL_EXPORTER_ENDPOINT" }));

    expect(() =>
      validateOtelCollectorBackendSelection({
        NODE_ENV: "production",
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://[::1]:4318",
      }),
    ).toThrowError(expect.objectContaining({ code: "INSECURE_PRODUCTION_OTEL_ENDPOINT" }));

    // env.ts handles blank OTEL env values safely and exports boolean OTEL_SDK_DISABLED
    const savedEnv = {
      SKIP_DOTENV_LOAD: process.env.SKIP_DOTENV_LOAD,
      OTEL_COLLECTOR_PROFILE: process.env.OTEL_COLLECTOR_PROFILE,
      OTEL_TRACE_BACKEND: process.env.OTEL_TRACE_BACKEND,
      OTEL_EXPORTER_OTLP_PROTOCOL: process.env.OTEL_EXPORTER_OTLP_PROTOCOL,
      OTEL_TRACES_SAMPLER: process.env.OTEL_TRACES_SAMPLER,
      OTEL_TRACES_SAMPLER_ARG: process.env.OTEL_TRACES_SAMPLER_ARG,
      OTEL_SDK_DISABLED: process.env.OTEL_SDK_DISABLED,
    };
    try {
      vi.resetModules();
      process.env.SKIP_DOTENV_LOAD = "true";
      process.env.OTEL_COLLECTOR_PROFILE = "";
      process.env.OTEL_TRACE_BACKEND = "";
      process.env.OTEL_EXPORTER_OTLP_PROTOCOL = "";
      process.env.OTEL_TRACES_SAMPLER = "";
      process.env.OTEL_TRACES_SAMPLER_ARG = "";
      process.env.OTEL_SDK_DISABLED = "true";
      const { env: loadedEnv } = await import("../src/config/env.js");
      expect(loadedEnv.OTEL_COLLECTOR_PROFILE).toBe("otel-collector-tempo");
      expect(loadedEnv.OTEL_TRACE_BACKEND).toBe("grafana-tempo");
      expect(loadedEnv.OTEL_EXPORTER_OTLP_PROTOCOL).toBe("http/protobuf");
      expect(loadedEnv.OTEL_TRACES_SAMPLER).toBe("parentbased_traceidratio");
      expect(loadedEnv.OTEL_TRACES_SAMPLER_ARG).toBe(0.25);
      expect(loadedEnv.OTEL_SDK_DISABLED).toBe(true);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      vi.resetModules();
    }

    // Restores process.env sampler keys after shutdownTelemetry and preserves active SDK on invalid reconfigure
    const prevSampler = process.env.OTEL_TRACES_SAMPLER;
    const prevSamplerArg = process.env.OTEL_TRACES_SAMPLER_ARG;
    process.env.OTEL_TRACES_SAMPLER = "parentbased_always_off";
    process.env.OTEL_TRACES_SAMPLER_ARG = "0.1";
    const collector = await createMockOtlpCollector();
    try {
      const r1 = await startSelectedTelemetryRuntime({
        NODE_ENV: "test",
        OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint,
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        OTEL_TRACES_SAMPLER: "always_on",
        OTEL_TRACES_SAMPLER_ARG: "1",
      });
      expect(isTelemetryEnabled()).toBe(true);
      expect(r1.registrationCount).toBe(1);

      // Failed reconfigure must not tear down active SDK
      await expect(
        startSelectedTelemetryRuntime({ OTEL_COLLECTOR_PROFILE: "bad-profile" }),
      ).rejects.toThrow(OtelCollectorSelectionError);
      expect(isTelemetryEnabled()).toBe(true);

      // Reconfigure with a changed valid fingerprint cleanly replaces SDK
      const r2 = await startSelectedTelemetryRuntime({
        NODE_ENV: "test",
        OTEL_SERVICE_NAME: "daily-ev-news-agent-reconfigured",
        OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint,
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        OTEL_TRACES_SAMPLER: "always_on",
        OTEL_TRACES_SAMPLER_ARG: "1",
      });
      expect(r2.registrationCount).toBe(2);

      // Real EventOutboxDispatcher.dispatchOnce propagates W3C traceparent & exports correlated span
      let publishedHeaders: Record<string, string> = {};
      const outboxRepo = {
        claimBatch: vi.fn(async () => [
          {
            eventId: "outbox-real-evt-900",
            idempotencyKey: "idem-900",
            topic: "ingestion.completed",
            key: "pipe-900",
            aggregateId: "pipe-900",
            correlationId: "pipe-900",
            version: 1,
            occurredAt: "2026-12-30T21:15:00.000Z",
            source: "pipeline.ingestion",
            payload: { ok: true },
            attempts: 1,
          },
        ]),
        markDispatched: vi.fn(async () => ({ dispatchedAt: "2026-12-30T21:15:01.000Z" })),
        upsertConsumerOffset: vi.fn(async () => undefined),
        recordDispatchRun: vi.fn(async () => undefined),
      } as unknown as EventOutboxRepository;
      const broker: EventBrokerPublisher = {
        provider: "kafka",
        connect: vi.fn(async () => undefined),
        checkReadiness: vi.fn(async () => undefined),
        publish: vi.fn(async (msg) => {
          publishedHeaders = { ...(msg.headers ?? {}) };
        }),
        close: vi.fn(async () => undefined),
      };
      const dispatcher = new EventOutboxDispatcher(outboxRepo, broker, {
        enabled: true,
        consumerId: "den14-unit-dispatcher",
      });

      await withPipelineRunTrace({ runId: "pipe-900", trigger: "manual", correlationId: "pipe-900" }, async () => {
        const res = await dispatcher.dispatchOnce();
        expect(res.dispatched).toBe(1);
        await expect(
          withEditorialHarnessTrace(
            {
              taskId: EDITORIAL_RECOMMENDATION_TASK_ID,
              taskVersion: 1,
              correlationId: "pipe-900",
              provider: "local",
            },
            async () => {
              throw new Error("unhandled_harness_crash");
            },
          ),
        ).rejects.toThrow("unhandled_harness_crash");
        return { status: "success" };
      });

      await shutdownTelemetry();
      expect(process.env.OTEL_TRACES_SAMPLER).toBe("parentbased_always_off");
      expect(process.env.OTEL_TRACES_SAMPLER_ARG).toBe("0.1");

      const spans = collectJsonSpans(collector.payloads);
      const pSpan = spans.find((s) => s.name === "pipeline.run" && s.attributes["pipeline.run_id"] === "pipe-900");
      const oSpan = spans.find((s) => s.name === "outbox.dispatch" && s.attributes["outbox.event_id"] === "outbox-real-evt-900");
      const hSpan = spans.find((s) => s.name === "editorial_harness.recommend" && s.attributes["harness.correlation_id"] === "pipe-900");
      expect(pSpan).toBeDefined();
      expect(oSpan?.traceId).toBe(pSpan?.traceId);
      expect(hSpan?.attributes["harness.status"]).toBe("failed");
      expect(publishedHeaders.traceparent).toMatch(new RegExp(`^00-${pSpan?.traceId}-[0-9a-f]{16}-01$`));
    } finally {
      await collector.close();
      if (prevSampler === undefined) delete process.env.OTEL_TRACES_SAMPLER;
      else process.env.OTEL_TRACES_SAMPLER = prevSampler;
      if (prevSamplerArg === undefined) delete process.env.OTEL_TRACES_SAMPLER_ARG;
      else process.env.OTEL_TRACES_SAMPLER_ARG = prevSamplerArg;
    }
  });

  it("honors http/protobuf wire protocol, disables stray metrics/logs exporters, shuts down active SDK on disable, rejects production placeholders, and enforces K8s OTLP egress", async () => {
    // 1. Production placeholder OTLP endpoints fail closed
    expect(() =>
      validateOtelCollectorBackendSelection({
        NODE_ENV: "production",
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://REPLACE_WITH_OTEL_COLLECTOR:4318",
      }),
    ).toThrowError(expect.objectContaining({ code: "INSECURE_PRODUCTION_OTEL_ENDPOINT" }));
    expect(() =>
      validateOtelCollectorBackendSelection({
        NODE_ENV: "production",
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://replace_me.observability.example:4318",
      }),
    ).toThrowError(expect.objectContaining({ code: "INSECURE_PRODUCTION_OTEL_ENDPOINT" }));

    // 2. http/protobuf exports application/x-protobuf to /v1/traces (even if process.env.OTEL_SDK_DISABLED=true)
    //    and never dials /v1/metrics or /v1/logs; calling startSelectedTelemetryRuntime with disabled shuts down active SDK.
    const savedSdkDisabled = process.env.OTEL_SDK_DISABLED;
    const savedOtlpProtocol = process.env.OTEL_EXPORTER_OTLP_PROTOCOL;
    const savedTracesProtocol = process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL;
    const savedTracesEndpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    const savedTracesExporter = process.env.OTEL_TRACES_EXPORTER;
    process.env.OTEL_SDK_DISABLED = "true";
    const collector = await createMockOtlpCollector();
    try {
      const receipt = await startSelectedTelemetryRuntime({
        NODE_ENV: "test",
        OTEL_SDK_DISABLED: "false",
        OTEL_COLLECTOR_PROFILE: "otel-collector-tempo",
        OTEL_TRACE_BACKEND: "grafana-tempo",
        OTEL_EXPORTER_OTLP_ENDPOINT: collector.endpoint,
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
        OTEL_TRACES_SAMPLER: "always_on",
        OTEL_TRACES_SAMPLER_ARG: "1",
      });
      expect(receipt.enabled).toBe(true);
      expect(isTelemetryEnabled()).toBe(true);

      await withPipelineRunTrace({ runId: "pipe-proto-1", trigger: "manual", correlationId: "pipe-proto-1" }, async () => ({
        status: "success",
      }));

      // Disabling runtime while active must shut down and flush the active SDK cleanly
      const disabledReceipt = await startSelectedTelemetryRuntime({
        NODE_ENV: "test",
        OTEL_COLLECTOR_PROFILE: "disabled",
      });
      expect(disabledReceipt.enabled).toBe(false);
      expect(isTelemetryEnabled()).toBe(false);
      expect(getTelemetryRuntimeStatus().selection).toBeNull();
      expect(process.env.OTEL_SDK_DISABLED).toBe("true");
      expect(process.env.OTEL_EXPORTER_OTLP_PROTOCOL).toBe(savedOtlpProtocol);
      expect(process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL).toBe(savedTracesProtocol);
      expect(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBe(savedTracesEndpoint);
      expect(process.env.OTEL_TRACES_EXPORTER).toBe(savedTracesExporter);

      const traceRequests = collector.payloads.filter((p) => p.url.endsWith("/v1/traces"));
      const straySignalRequests = collector.payloads.filter(
        (p) => p.url.endsWith("/v1/metrics") || p.url.endsWith("/v1/logs"),
      );
      expect(traceRequests.length).toBeGreaterThanOrEqual(1);
      expect(String(traceRequests[0]?.headers["content-type"] || "")).toContain("application/x-protobuf");
      expect(Number(traceRequests[0]?.body?.nonJsonBytes || 0)).toBeGreaterThan(0);
      expect(straySignalRequests).toEqual([]);
    } finally {
      await collector.close();
      if (savedSdkDisabled === undefined) delete process.env.OTEL_SDK_DISABLED;
      else process.env.OTEL_SDK_DISABLED = savedSdkDisabled;
      if (savedOtlpProtocol === undefined) delete process.env.OTEL_EXPORTER_OTLP_PROTOCOL;
      else process.env.OTEL_EXPORTER_OTLP_PROTOCOL = savedOtlpProtocol;
      if (savedTracesProtocol === undefined) delete process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL;
      else process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = savedTracesProtocol;
      if (savedTracesEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = savedTracesEndpoint;
      if (savedTracesExporter === undefined) delete process.env.OTEL_TRACES_EXPORTER;
      else process.env.OTEL_TRACES_EXPORTER = savedTracesExporter;
    }

    // 3. Kubernetes NetworkPolicies explicitly allow least-privilege TCP 4318 egress to otel-collector in observability-agents
    for (const relPath of ["deploy/k8s/network-policy.yaml", "k8s/base/network-policy.yaml"]) {
      const yaml = fs.readFileSync(path.resolve(process.cwd(), "..", relPath), "utf8");
      expect(yaml, `${relPath} missing observability-agents namespace selector`).toContain(
        "kubernetes.io/metadata.name: observability-agents",
      );
      expect(yaml, `${relPath} missing opentelemetry-collector pod selector`).toContain(
        "app.kubernetes.io/name: opentelemetry-collector",
      );
      expect(yaml, `${relPath} missing otel-collector instance selector`).toContain(
        "app.kubernetes.io/instance: otel-collector",
      );
      expect(yaml, `${relPath} missing OTLP/HTTP port 4318 egress`).toContain("port: 4318");
    }
  });
});
