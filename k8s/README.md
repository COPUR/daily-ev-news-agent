# Local Kubernetes Deployment

This profile targets the `docker-desktop` context. Docker Desktop is the cluster
manager and uses kind internally as its Kubernetes provider; this repository does
not create or manage a separate kind cluster. A stopped historical Minikube
container is not part of the active deployment.

The default `local-reliability` overlay deploys:

- MongoDB 8 as a single-node `rs0` replica-set StatefulSet with an 8 Gi PVC;
- the Node API as a separate StatefulSet;
- Redis as a derived cache;
- Redpanda/Kafka and RabbitMQ as derived event delivery paths;
- a deterministic local LLM compatibility service.

MongoDB is the only authoritative application store. The single-node replica set
provides transaction semantics for local development, but is not production HA.
Production must use a three-member replica set (or a managed MongoDB service),
authentication, TLS, backups, monitoring, and restore drills.

## Deploy

From the repository root:

```bash
./scripts/k8s-local-up.sh
```

The script refuses to deploy to a context other than `docker-desktop` unless
`K8S_CONTEXT` is explicitly set. It builds the images, applies the selected
overlay, assigns content-stamped local image tags so `IfNotPresent` cannot reuse
stale builds, waits for MongoDB, initializes `rs0`, synchronizes the application
indexes, and rolls the API only after dependencies are ready.

The Kubernetes base also synchronizes the 31-source RSS/scrape catalog on API
startup, disables dummy sources, and runs the lease-guarded source worker every
15 minutes with bounded concurrency. Existing source enable/disable choices are
preserved on subsequent restarts.

Open the dashboard in a second terminal:

```bash
kubectl -n daily-ev-news port-forward service/daily-ev-news-agent 8000:8000
```

Then validate:

```bash
curl http://127.0.0.1:8000/health
curl 'http://127.0.0.1:8000/health/verbose?probe=false'
```

## Observability backend

Install the pinned Prometheus Operator, Grafana, Alertmanager, Loki, Tempo, and
OpenTelemetry Collector charts after the application is running:

```bash
./scripts/observability-up.sh
./scripts/observability-status.sh
```

Start local-only access in a dedicated terminal:

```bash
./scripts/observability-forward.sh
```

This exposes Grafana on `http://127.0.0.1:3000`, Prometheus on
`http://127.0.0.1:9090`, and Alertmanager on `http://127.0.0.1:9093` until the
script is stopped. The Grafana password remains in a Kubernetes Secret; use the
read command printed by `observability-up.sh` and do not redirect it to a file.

Grafana provisions separate reports for different operational roles:

- `http://127.0.0.1:3000/d/daily-ev-business-outcomes` covers the content funnel,
  signal acceptance, source reliability, run outcomes, and editorial output.
- `http://127.0.0.1:3000/d/daily-ev-technical-operations` covers HTTP RED,
  pipeline/connector latency, Node.js health, restarts, and redacted logs.
- `http://127.0.0.1:3000/d/daily-ev-news-agent` remains the SLO-oriented
  service overview.

Reports are read-only telemetry views. They do not replace MongoDB-backed
article, approval, source, or publication records.

The local topology uses persistent single-replica backends because Docker
Desktop has one failure domain. It provides complete metrics, logs, traces,
dashboards, SLO evaluation, and alert inspection, but it is not production HA.
Production requirements and failure behavior are defined in
[Observability Architecture](../docs/architecture/OBSERVABILITY_ARCHITECTURE.md).

Set `K8S_OVERLAY=local-mock` for the lightweight profile without broker/cache
services. MongoDB remains present because it is authoritative.

Use `K8S_OVERLAY=local-mongo-ha` to deploy a 3-voting-member `rs0` replica set
(`StatefulSet/mongodb` with `replicas: 3`, `PodDisruptionBudget` `minAvailable: 2`,
`MONGODB_REQUIRE_HA=true`, and `w=majority&journal=true`):

```bash
K8S_OVERLAY=local-mongo-ha ./scripts/k8s-local-up.sh
./scripts/drill-mongo-ha.sh --mode k8s
```

See [MongoDB HA Drills Runbook](../docs/runbooks/mongodb-ha-drills.md) for the
full REL-001 failover, partition, restore, RPO/RTO, and lease drills.

Use `K8S_OVERLAY=editorial-harness-worker` (layered on `local-mongo-ha`) to
deploy the dedicated, separately scalable `editorial-harness-worker`
`Deployment` with its own `ServiceAccount` (`automountServiceAccountToken:
false`), `HorizontalPodAutoscaler`, `PodDisruptionBudget`, read-only root
filesystem, runtime kill switch (`AI_HARNESS_WORKER_ENABLED`), capacity and
ownership approval gates, and default-deny `NetworkPolicy` permitting egress
only to DNS, the internal model service, the MongoDB replica set, and approved
event brokers:

```bash
K8S_OVERLAY=editorial-harness-worker ./scripts/k8s-local-up.sh
```

Use the Sentinel profile to run three Redis data pods with three colocated
Sentinel processes and native master discovery in the Node Redis client:

```bash
K8S_OVERLAY=local-sentinel ./scripts/k8s-local-up.sh
```

This is a local failover exercise on one Docker Desktop node, not production
fault-domain isolation. Production Redis replicas and Sentinel voters must be
spread across independent nodes/zones with authentication, TLS, and backups.

The Sentinel overlay also connects advisory news analysis, ambiguous-only dedup
adjudication, repeated-failure scraper diagnostics, Turkish article variants,
and daily-post drafting to the host Ollama model `qwen3.8:latest`. Start Ollama
and install the model before applying the overlay:

```bash
ollama pull qwen3.8:latest
curl -fsS http://127.0.0.1:11434/api/tags
K8S_OVERLAY=local-sentinel ./scripts/k8s-local-up.sh
```

No API key or Kubernetes Secret is used for host Ollama. The local-only network
policy permits the application pod to reach only Docker Desktop's host gateway
`192.168.65.254/32` on TCP `11434`; base and production egress remain unchanged.
If Docker Desktop uses a different gateway, update that single `/32` after
verifying it from the node. Never replace it with unrestricted private-network
or `0.0.0.0/0` egress.

The mock local-LLM workload remains available to the reliability profile, but
`LOCAL_LLM_BASE_URL` is intentionally empty in the Sentinel overlay so all
configured content workflows use the audited `ollama` gateway strategy.
Scraper diagnostics are capped at two calls per ingestion run, receive no HTML
or tools, and cannot mutate source configuration. The base profile keeps
`SCRAPER_ADVISOR_ENABLED=false`.
The Run Trace Explorer remains read-only. Local Sentinel also enables governed
Qwen improvement proposal generation, but approval stops at
`approved_for_sandbox`; there is no filesystem, Git, test runner, hot-code
replacement, broker, or deployment capability. Base keeps
`SCRAPER_IMPROVEMENT_PROPOSALS_ENABLED=false`.

## State and recovery

- MongoDB data is stored in the `mongodb-data-mongodb-0` PVC at `/data/db`.
- Application pods have only ephemeral `/tmp`; there are no database or runtime
  JSON volumes attached to the application.
- Startup, readiness, and liveness probes keep traffic away from unavailable
  dependencies.
- The replica-set initialization Job is idempotent.
- Restricted pod security, non-root execution, read-only application root
  filesystems, and network policies are enforced.
- Back up MongoDB with a replica-set-aware snapshot or `mongodump`; test
  `mongorestore` into an isolated database before relying on a backup.

## Remove

```bash
./scripts/k8s-local-down.sh
```

This deletes the namespace and its local PVC-backed data. Take a backup first if
the local cluster contains data that must be retained.
