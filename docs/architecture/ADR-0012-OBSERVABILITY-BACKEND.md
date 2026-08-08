# ADR-0012: Local Full-Stack Observability Backend

- Status: Accepted
- Date: 2026-08-07
- Scope: Kubernetes runtime and Node.js infrastructure adapters

## Context

Headlamp exposes Kubernetes object state but does not provide historical metrics,
central log search, distributed traces, SLO evaluation, or alert routing. The
application also needs telemetry that remains non-authoritative and does not
couple domain workflows to an observability vendor.

The active Docker Desktop cluster has four CPUs and 8 GB of memory. A full Tempo
3 microservices deployment would add Kafka-backed block builders, live stores,
and backend workers and would compete with the application runtime for local
resources.

## Decision

Use an OpenTelemetry and Prometheus-compatible observability boundary:

- The Node.js process exports bounded-cardinality Prometheus RED metrics at
  `/metrics` and OTLP/HTTP traces to the OpenTelemetry Collector.
- Application and platform logs remain JSON on stdout. A Collector DaemonSet
  reads Kubernetes container logs, attaches Kubernetes resource attributes, and
  masks sensitive values before export.
- The Collector is the only application trace export target. It removes
  authorization, cookie, query-string, database-statement, and model-content
  attributes before sending traces to Tempo.
- Prometheus Operator discovers explicitly labelled ServiceMonitor and
  PrometheusRule resources. Alertmanager evaluates the resulting firing alerts.
- Loki stores logs, Tempo stores traces, and Grafana correlates metrics, logs,
  exemplars, and traces.
- MongoDB remains the sole application authority. Telemetry export failure never
  changes domain state and is not on the transaction critical path.

The local profile uses current, non-deprecated charts and a single persistent
Tempo 2.10 instance. This is a resource-aware local topology, not a production
HA claim. Production must use replicated backends and object storage or managed
equivalents, independent failure domains, TLS, OIDC, backup/restore drills, and
an externally delivered Alertmanager receiver.

## Security Controls

- No telemetry credential is committed to the repository or written by setup
  scripts to a local file.
- Grafana creates its admin credential as a Kubernetes Secret. Anonymous access
  and user self-registration are disabled.
- Prometheus, Loki, Tempo, Alertmanager, and Collector services are ClusterIP
  only. Local access uses guarded `kubectl port-forward` commands.
- The Collector log agent runs alone in `observability-agents`. That namespace
  has an explicit privileged PSS exception because Kubernetes node logs require
  read-only hostPath mounts. The pod has no host network/PID access, drops Linux
  capabilities, disables privilege escalation, and its RBAC is read-only for
  pod metadata. The image runs as root only to read Docker Desktop's protected
  node log files; a non-root rollout was verified to stop log ingestion.
- Model prompts and completions are excluded from auto-instrumentation and are
  removed again by Collector attribute policy.
- User-controlled article identifiers and request paths cannot become metric
  labels; route templates or the fixed `unmatched` label are used.
- Local retention is seven days and persistent volumes are retained across
  chart rollouts.

## Consequences

- Operators gain historical service health, searchable logs, trace-to-log
  correlation, service graphs, and multi-window error-budget alerts.
- Collector and backend outages degrade observability but do not stop ingestion,
  editorial, or publishing transactions.
- Local Alertmanager uses a null receiver so no external notification secret is
  required. Firing alerts remain visible in Alertmanager, Grafana, and the
  read-only Codex observer. Production delivery configuration is mandatory.
- The local single-replica backends can lose availability during node failure.
  This limitation is explicit and must not be copied into a production profile.
