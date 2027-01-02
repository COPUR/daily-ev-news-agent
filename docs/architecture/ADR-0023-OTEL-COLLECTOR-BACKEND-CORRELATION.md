# ADR-0023: OpenTelemetry Collector & Grafana Tempo Trace Backend Selection and Domain ID Correlation

- Status: Accepted
- Date: 2026-12-30
- Backlog: HARN-009 / DEN-14
- Extends: [ADR-0012](ADR-0012-OBSERVABILITY-BACKEND.md), [OBSERVABILITY_ARCHITECTURE.md](OBSERVABILITY_ARCHITECTURE.md)

## Context

`ADR-0012` introduced a local full-stack observability topology using OpenTelemetry Collector and Grafana Tempo, and `HARN-005` introduced the MongoDB `ai_harness_runs` ledger. However, `HARN-009` remained open because:

1. Collector and trace-backend selection were not codified or validated fail-closed across local and production configurations (`OTEL_COLLECTOR_PROFILE`, `OTEL_TRACE_BACKEND`, transport protocol, sampler bounds, and non-loopback `https://` enforcement in production).
2. While `pipeline.run` created a root span, transactional outbox dispatch (`EventOutboxDispatcher.dispatchOnce`) and editorial AI harness executions (`EditorialRecommendationService.recommend`) did not emit correlated child spans or persist `traceId`/`spanId` onto `ai_harness_runs` ledger records, nor propagate W3C `traceparent` headers onto broker messages.

## Decision

1. **Selected Collector & Trace Backend Boundary:**
   - **Collector:** OpenTelemetry Collector Contrib (`otel/opentelemetry-collector-contrib`, Helm chart `open-telemetry/opentelemetry-collector` in `k8s/observability/values/otel-collector.yaml`), selected via `OTEL_COLLECTOR_PROFILE=otel-collector-tempo` (or `disabled`).
   - **Trace Backend:** Grafana Tempo (`OTEL_TRACE_BACKEND=grafana-tempo`, or `none` when disabled), receiving redacted OTLP/HTTP traces exclusively from the Collector (`otlp_http/tempo`).
   - **Application Export Boundary:** The Node.js runtime exports OTLP/HTTP traces (`http/protobuf` or `http/json`, traces-only with stray OTLP metrics/logs exporters disabled) exclusively to the Collector (`OTEL_EXPORTER_OTLP_ENDPOINT`), never directly to Tempo or external proprietary SaaS vendors. Kubernetes NetworkPolicies (`deploy/k8s/network-policy.yaml`, `k8s/base/network-policy.yaml`) restrict Collector egress to TCP `4318` on `observability-agents/otel-collector`. When `OTEL_EXPORTER_OTLP_ENDPOINT` is empty, telemetry stays inert with zero heavyweight SDK startup overhead.

2. **Fail-Closed Selection & Transport Policy (`validateOtelCollectorBackendSelection`):**
   - Rejects unknown `OTEL_COLLECTOR_PROFILE`, `OTEL_TRACE_BACKEND`, `OTEL_EXPORTER_OTLP_PROTOCOL`, or `OTEL_TRACES_SAMPLER` values with explicit typed `OtelCollectorSelectionError` codes.
   - Rejects OTLP endpoints containing embedded credentials (`username`/`password`), query strings, or non-HTTP(S) schemes.
   - Rejects `OTEL_TRACES_SAMPLER_ARG` outside `[0, 1]`.
   - Enforces non-loopback `https://` OTLP Collector endpoints when `NODE_ENV=production` and telemetry is enabled (`INSECURE_PRODUCTION_OTEL_ENDPOINT`), wired into `productionSecurityConfigurationErrors`.
   - Guarantees idempotent SDK startup (`startSelectedTelemetryRuntime`) by selection SHA-256 fingerprint so repeated invocations never register duplicate global tracer providers.

3. **End-to-End Trace Correlation Across Pipeline, Outbox, and Harness Ledger:**
   - **Pipeline (`pipeline.run`):** Records `pipeline.run_id`, `pipeline.correlation_id`, `pipeline.trigger`, and `pipeline.status`, persisting `traceId` on `pipeline_runs` and `traceId`/`spanId` on `pipeline_logs`.
   - **Transactional Outbox (`outbox.dispatch`):** `withOutboxDispatchTrace` wraps each outbox broker publish with `outbox.event_id`, `outbox.topic`, `outbox.aggregate_id`, `outbox.correlation_id`, and `messaging.system`, and injects W3C `traceparent`/`tracestate` headers into outgoing Kafka/RabbitMQ broker headers.
   - **AI Harness Ledger (`editorial_harness.recommend`):** `withEditorialHarnessTrace` wraps tool-free harness execution with `harness.ledger_id`, `harness.task_id`, `harness.task_version`, `harness.correlation_id`, `pipeline.run_id`, and `harness.status` (`completed` | `blocked` | `failed`). `MongooseEditorialHarnessLedger` persists `traceId` and `spanId` on `ai_harness_runs`, and `GET /pipeline/runs/:runId/trace` exposes `traceId` and `spanId` on `aiRuns` without exposing model prompts or outputs.

4. **Payload-Blind Redaction Invariant:**
   - OpenAI auto-instrumentation remains disabled; span error handlers record sanitized `error.type` and bounded error codes rather than raw exception messages or article/prompt payloads.
   - Collector `attributes/redact_spans` deletes `authorization`, `x-internal-authorization`, `dpop`, `cookie`, `set-cookie`, `url.query`, `db.statement`, `db.query.text`, `gen_ai.*`, and `llm.*` attributes while preserving `pipeline.run_id`, `outbox.event_id`, and `harness.ledger_id`.

## Consequences

- Operators can pivot deterministically from a `pipeline.run_id`, `outbox.event_id`, or `ai_harness_runs.id` (`harness.ledger_id`) to the exact distributed trace in Grafana Tempo and correlated structured logs in Loki.
- MongoDB remains the sole authoritative system of record; Collector or Tempo unavailability never blocks or rolls back ingestion, outbox persistence, or editorial workflows.
