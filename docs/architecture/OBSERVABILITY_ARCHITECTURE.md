# Observability Architecture

## Objectives

The observability backend implements the three telemetry signals plus alerting
without making telemetry an application authority:

| Signal | Source | Pipeline | Backend | Retention |
| --- | --- | --- | --- | --- |
| Metrics | Node process, Kubernetes, Loki, Tempo, Collector | Prometheus pull and Tempo remote-write | Prometheus | 7 days or 12 GB |
| Logs | Kubernetes container stdout/stderr | OTel filelog, Kubernetes enrichment, redaction | Loki | 7 days |
| Traces | Express, HTTP clients, MongoDB and supported Node libraries | OTLP/HTTP, attribute deletion and URL masking | Tempo | 7 days |
| Alerts | SLI recording rules and platform rules | Prometheus evaluation | Alertmanager | 120 hours |

The rendered C4 view is
[ObservabilityC4Container.svg](../../nodejs/docs/diagrams/rendered/ObservabilityC4Container.svg),
and the incident flow is
[ObservabilityIncidentSequence.svg](../../nodejs/docs/diagrams/rendered/ObservabilityIncidentSequence.svg).

## SLOs

The initial service-level objectives apply to the API service:

| SLO | Objective | SLI | Evaluation |
| --- | --- | --- | --- |
| Availability | 99.5% over a rolling 30-day window | Non-5xx responses divided by measured non-health HTTP responses | Multi-window burn-rate alerts at 14.4x and 6x |
| Latency | p95 below 2 seconds | Histogram quantile over normalized route templates | Warning after 10 continuous minutes |
| Telemetry delivery | No sustained exporter loss | Collector failed span and log export counters | Warning when failures persist for 5 minutes |

The 99.5% availability target permits 3 hours 36 minutes of error budget in a
30-day period. The fast-burn alert uses 5-minute and 1-hour windows. The
sustained alert uses 30-minute and 6-hour windows. Low-traffic guards prevent
division noise from paging an idle local service.
Readiness/liveness traffic on `/health`, `/health/*`, `/api/health`, and
`/api/health/*` is excluded from availability and latency SLIs so probes cannot
mask workload failures.

## Cardinality Policy

- Allowed HTTP labels are method, normalized Express route template, and status
  code.
- Allowed pipeline and business labels are bounded server-owned values only:
  `status`, `trigger`, `kind`, `stage`, `outcome`, `source_type`, `result`, and
  `language`. Unknown input is collapsed to `unknown` or `other` instead of
  creating a new time series.
- Article IDs, URLs, query values, titles, source names supplied at runtime,
  request IDs, user IDs, and model names are prohibited metric labels.
- Unmatched requests collapse to `unmatched`; oversized route templates collapse
  to `oversized_route_template`.
- Trace IDs and span IDs are log fields, not metric labels.

## Reporting Views

Grafana provisions three read-only views from version-controlled dashboards:

| Report | Audience | Purpose |
| --- | --- | --- |
| `Daily EV News Agent - Business Outcomes` | Editorial and product operators | Latest content funnel, 2026 signal acceptance, source reliability, completed runs, and editorial-output mix |
| `Daily EV News Agent - Technical Operations` | Engineers and SRE | HTTP RED signals, pipeline and connector latency, governed command dispatch/reconciliation, Node.js pressure, Kubernetes restarts, and redacted warning/error logs |
| `Daily EV News Agent - Service Overview` | Incident responders | SLO-focused service summary and first-response navigation |

Business counters are process telemetry, not financial or editorial records.
MongoDB remains authoritative for source items, articles, approvals, and
publishing state. Counter continuity is provided by Prometheus retention across
process restarts; latest-run gauges are repopulated when the restarted process
completes its next meaningful pipeline run. Poll cycles in which every source is
skipped as not due do not erase the latest business outcome. Dashboard actions
cannot approve, publish, or change source configuration.

The business report uses these bounded metric families:

- `daily_ev_news_pipeline_runs_total` and
  `daily_ev_news_pipeline_run_duration_seconds` for run outcomes;
- `daily_ev_news_pipeline_items_total` and
  `daily_ev_news_pipeline_last_run_items` for the ingestion-to-selection funnel;
- `daily_ev_news_source_attempts_total`, `daily_ev_news_source_items_total`, and
  their latest-run gauges for connector reliability and signal acceptance;
- `daily_ev_news_editorial_outputs_total` for generated, reused, skipped, or
  absent editorial output by `en`, `tr`, or `unknown` language.

The technical report combines those pipeline histograms with HTTP RED metrics,
default Node.js process metrics, kube-state-metrics, and Collector-redacted Loki
records. It intentionally avoids source-level drill-down because source names
and URLs are prohibited metric labels.

Governed manual command delivery adds two bounded families:
`daily_ev_news_pipeline_operations_dispatch_cycles_total{result}` and
`daily_ev_news_pipeline_operations_dispatch_actions_total{kind}`. They show
accepted-work dispatch, start failures, stale-claim recovery, and run
reconciliation without actor, command, run, source, error, or token labels.

## Privacy And Security

Telemetry is untrusted boundary data. Defense in depth is applied before a
backend persists it:

1. Application log redaction removes known credential fields.
2. OpenAI auto-instrumentation is disabled so prompts and responses are not
   captured.
3. Collector log transforms mask bearer values, secret-like assignments,
   MongoDB URL credentials, and email addresses.
4. Collector trace processors delete authorization, cookie, URL query,
   database-statement, and generative-AI content attributes.
5. Backend services are internal-only and Grafana requires login.

Kubernetes node log collection is the only Pod Security Standards exception.
The Collector DaemonSet is isolated in `observability-agents`, mounts only node
log paths read-only, does not use host networking or host PID, drops Linux
capabilities, and can only read the Kubernetes metadata needed for enrichment.
It uses the image's root user solely because Docker Desktop protects node log
files from non-root readers; privilege escalation remains disabled.
Its ingress policy accepts OTLP from `daily-ev-news` and metrics scraping from
`observability`; all storage backends remain in the baseline-enforced namespace.

Telemetry must never contain access tokens, refresh tokens, DPoP proofs, API
keys, model prompts, model outputs, raw article bodies, or runtime secret values.
Any new instrumentation library requires dependency inventory review and a
fixture proving that this policy still holds.

## Domain Trace Explorer

`GET /pipeline/runs/:runId/trace` is a domain-oriented read model for human
investigation. It groups redacted pipeline logs into the ordered ingestion,
normalization, enrichment, deduplication, and ranking/draft stages and links
safe scraper advisory and AI harness metadata. New pipeline records persist the
run `correlationId` and sampled OpenTelemetry `traceId`/`spanId` when present.
Every scheduler, API, and manual pipeline execution is wrapped in a
`pipeline.run` root span, so the authoritative run and its persisted stage logs
share one trace context whenever OpenTelemetry export is enabled.

The read model deliberately omits model prompt and response previews. It does
not query Tempo or Loki directly and cannot mutate pipeline state. Backend
deep-links, trace search, and log search remain a later presentation-layer
enhancement; MongoDB remains the authoritative operational evidence source.

## Failure Model

- Prometheus unavailable: the application continues; metrics history and SLO
  evaluation pause.
- Collector unavailable: the Node OTLP exporter drops or retries asynchronously;
  application requests and database transactions continue.
- Loki unavailable: Collector retries with a bounded queue; Kubernetes stdout
  remains available for short-term diagnosis.
- Tempo unavailable: Collector retries with a bounded queue; no domain rollback
  is attempted.
- Alertmanager unavailable: alert evaluation remains visible in Prometheus but
  notifications pause.
- Grafana unavailable: source backends continue collecting data.

Database and delivery reliability adds payload-blind MongoDB command latency,
driver pool pressure, WiredTiger cache usage, replica lag, authoritative
transaction outcomes, event/catalog outbox age, DLQ lifecycle counts, and
collector health. Thresholds, ownership, workload assumptions, privilege
boundaries, and failure tests are defined in
[REL-004 Database and Delivery Observability Gates](REL-004-OBSERVABILITY-GATES.md).

## Local Operations

Install or reconcile the stack:

```bash
./scripts/observability-up.sh
```

Start guarded local access:

```bash
./scripts/observability-forward.sh
```

Inspect resources and discovery objects:

```bash
./scripts/observability-status.sh
```

Grafana is available at `http://127.0.0.1:3000`, Prometheus at
`http://127.0.0.1:9090`, and Alertmanager at `http://127.0.0.1:9093` while the
forwarding script runs. The Grafana credential remains in its Kubernetes Secret;
the setup script prints a command that reads it without persisting it.

## Production Profile Requirements

Before production promotion:

- run Prometheus in two or more replicas and remote-write to Thanos, Mimir, or a
  managed metrics service;
- run a three-member Alertmanager cluster with tested receiver delivery;
- use distributed Loki and Tempo with encrypted object storage and independent
  availability zones;
- enforce TLS or mTLS for scrape and OTLP traffic and OIDC/RBAC for Grafana;
- put retention, ingestion limits, cardinality budgets, and storage forecasts
  under change control;
- run synthetic probes, alert delivery tests, backup restore tests, and failure
  injection before release;
- store receiver and backend credentials only in the approved secret manager and
  synchronize them into Kubernetes without committing plaintext values.
