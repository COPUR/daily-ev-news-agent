# Runbook: Start and Operate (Node.js)

Primary runtime is `$REPO_ROOT/nodejs`.

## Prerequisites
- Node.js 24+
- MongoDB 8 replica set (or Docker + Docker Compose)

## Local start (without Docker)
1. `cd $REPO_ROOT/nodejs`
2. `cp .env.example .env`
3. `npm install`
4. Start `rs0` with `docker compose up -d mongodb mongodb-init`
5. `npm run mongo:indexes`
6. `npm run mongo:reconcile`
7. `npm run seed`
8. `npm run dev`

`mongo:indexes` performs the internal-auth token reconciliation before creating
the partial unique active-session index. For every username with legacy
duplicates it deterministically keeps the newest `issuedAt` row (highest `_id`
breaks ties) and revokes older active rows with reason
`legacy_duplicate_reconciliation`. The operation is idempotent. Treat any
reconciliation or index-build error as a failed deployment; retain the database
backup and logs, stop admission, and investigate the rows rather than dropping
the index or deleting records manually.

## Local start (Docker)
1. `cp nodejs/.env.example nodejs/.env`
2. `docker compose up --build`

The Compose profile starts Redpanda in Kafka-only routing mode and waits for a
one-shot topic bootstrap before starting the API. `event_outbox` remains the
authority: broker downtime delays delivery but does not roll back an accepted
MongoDB transaction. Inspect recovery with:

```bash
docker compose ps
docker compose logs --tail=100 redpanda redpanda-init app
docker compose exec redpanda rpk topic list --brokers=redpanda:9092
```

## Cluster start (Docker, separate app + Gemma LLM)
1. Ensure GGUF exists:
   `nodejs/.runtime/models/ytu-ce-cosmos/Turkish-Gemma-9b-T1/gguf/model-q4_k_m.gguf`
2. `./scripts/cluster-up.sh`
3. Stop with `./scripts/cluster-down.sh`

## Verify system health
- API health: `curl http://localhost:8000/health`
- API readiness: `curl --fail http://localhost:8000/ready`
- API verbose health: `curl http://localhost:8000/health/verbose`
- Dashboard: `http://localhost:8000/dashboard/`

Those unauthenticated verbose-health commands are for the default local mode
with OAuth disabled. In OAuth/DPoP deployments, `/health/verbose` and `/metrics`
require a DPoP-bound token carrying `system:operations`; `/health` and the
status-only `/ready` probe are public. `/ready` returns no dependency details and
becomes unavailable on a live MongoDB or outbox-broker failure. External provider
probes are disabled unless an authorized request explicitly sets `probe=true`.

## Local Qwen 3.8 workflow

Direct local Node runs persist the non-secret defaults
`LLM_PROVIDER=ollama`, `OLLAMA_MODEL=qwen3.8:latest`, and
`LOCAL_LLM_MODEL=qwen3.8:latest` in `.env.example`; an existing ignored `.env`
must carry the same values. Tokens and encryption keys remain runtime-only.

The `local-sentinel` Kubernetes overlay routes these bounded workflows through
host Ollama `qwen3.8:latest`:

- enrichment: advisory summary, impacts, risk flags, and confidence under
  `extractedFacts.ai_analysis`; deterministic facts, taxonomy, and ranking stay authoritative;
- dedup: AI is called only for deterministic `ambiguous` pairs and must exceed
  the configured confidence threshold; failures keep the deterministic result;
  `DEDUP_AI_MAX_ADJUDICATIONS_PER_RUN` bounds serial calls (default `4`) and
  budget-exhausted candidates remain distinct;
- scraper diagnostics: after repeated scrape failures, a tool-free advisor can
  add an allowlisted recommendation to pipeline evidence; it cannot fetch,
  change selectors, disable sources, or bypass SSRF/robots policy;
- Turkish localization and daily-post drafting: structured output is repaired
  by existing deterministic validators and still requires the normal human
  approval boundary before publishing.

Start and verify:

```bash
ollama list
curl -fsS http://127.0.0.1:11434/api/tags
curl -fsS -X POST http://127.0.0.1:11434/api/generate \
  -H 'Content-Type: application/json' \
  -d '{"model":"qwen3.8:latest","prompt":"Return OK only","stream":false,"think":false}'
K8S_OVERLAY=local-sentinel ./scripts/k8s-local-up.sh
curl -fsS http://127.0.0.1:8000/health/verbose
```

`GET /api/generate` returns `405 Method Not Allowed` by design; Ollama generation
requires `POST`. Model prompts and raw responses are not persisted by advisory
analysis. No local secret file is required.

Disable scraper advice immediately without disabling deterministic ingestion:

```bash
kubectl -n daily-ev-news patch configmap daily-ev-news-agent-config \
  --type merge -p '{"data":{"SCRAPER_ADVISOR_ENABLED":"false","SCRAPER_IMPROVEMENT_PROPOSALS_ENABLED":"false"}}'
kubectl -n daily-ev-news rollout restart statefulset/daily-ev-news-agent
```

This disables advisory inference and proposal/decision mutations. Existing
trace and proposal records remain read-only for incident review. An approval
atomically queues `scraper.improvement.implementation.requested.v1`; it is not
deployed code and no runtime patch executor exists. Inspect the proposal's
`implementation.requestId` and the matching `event_outbox` record when dispatch
is delayed. A `422 scraper_improvement_policy_rejected` response means the
server-owned governance gate rejected Qwen output before persistence. Review
the clause ID in the response and run trace; do not bypass or weaken the gate.

The next overlay reconcile restores the declared local profile value. Keep the
base value disabled for non-local environments until separately approved.

## Codex-assisted local observation

With the Docker Desktop Kubernetes context selected and the API port-forwarded
to port 8000, run this from the repository root:

```sh
./scripts/codex-local-observer.sh
```

The observer streams state changes from workload readiness, recent Kubernetes
warning events, application warning/error logs, and `/health/verbose`. It is
read-only, stores no output, and redacts common credential patterns before
printing. Keep the Codex task open while using the application so Codex can
inspect an alert, reproduce it, apply a scoped fix, and run the relevant tests.
The observer deliberately never invokes Codex or mutates code/infrastructure on
its own.

Optional controls:

- `OBSERVE_INTERVAL_SECONDS=5` changes the polling interval.
- `OBSERVE_EVENT_WINDOW_SECONDS=300` changes the recent event window.
- `HEALTH_URL=http://127.0.0.1:8000/health/verbose?probe=false` overrides the health endpoint.
- `K8S_CONTEXT` and `K8S_NAMESPACE` override the guarded cluster target.
- `OBSERVABILITY_NAMESPACE` and `OBSERVABILITY_AGENT_NAMESPACE` override the backend and log-agent namespaces.
- `PROMETHEUS_URL=http://127.0.0.1:9090` selects the read-only alert endpoint.

## Start the observability backend

From the repository root:

```sh
./scripts/observability-up.sh
./scripts/observability-forward.sh
```

The first command reconciles pinned Helm releases and waits for readiness. The
second command keeps local port-forwards open for Grafana, Prometheus, and
Alertmanager. Retrieve the generated Grafana admin password only with the
Kubernetes Secret read command printed by the setup script; never persist it.
Set `OBSERVABILITY_REFRESH_REPOS=true` only when the local Helm index must be
refreshed; normal reconciles use the cached index and pinned chart versions.

## Grafana business and technical reports

After `observability-forward.sh` is running, open:

- Business outcomes: `http://127.0.0.1:3000/d/daily-ev-business-outcomes`
- Technical operations: `http://127.0.0.1:3000/d/daily-ev-technical-operations`
- Service overview: `http://127.0.0.1:3000/d/daily-ev-news-agent`

The business report shows the latest completed content funnel, signal acceptance,
source-attempt outcomes, completed runs, and editorial output mix. The technical
report shows HTTP RED metrics, pipeline/stage/connector p95 latency, Node.js
runtime pressure, pod restarts, and redacted warnings/errors. These are read-only
operational projections; use MongoDB-backed application screens and APIs for
authoritative editorial or publishing decisions.

After an application restart, HTTP/runtime panels populate immediately. Latest
pipeline and source gauges require one completed run with business activity or a
real connector attempt; no-op polling runs do not erase them. Historical counters
remain queryable for the Prometheus retention window.

## Observability incident triage

1. Open Alertmanager at `http://127.0.0.1:9093` and identify the firing rule,
   labels, start time, and runbook link.
2. Open `Daily EV News Agent - Technical Operations` for request rate, 5xx ratio,
   p95 latency, stage/connector latency, pod restarts, and redacted errors. Use
   `Daily EV News Agent - Service Overview` for the SLO summary.
3. If the incident concerns missing or low-quality output, compare the same time
   window in `Daily EV News Agent - Business Outcomes` and inspect the content
   funnel, signal acceptance, source reliability, and editorial-output result.
4. Follow an exemplar or `trace_id` into Tempo, then use the trace-to-logs link
   to inspect redacted Loki records for the same request.
5. Compare the failure window with Kubernetes warning events and dependency
   readiness in Headlamp or `kubectl`.
6. Apply the smallest bounded fix, run focused tests and `npm run verify:fast`,
   then verify that the alert resolves and the SLI recovers.

The local Alertmanager receiver intentionally has no external delivery target.
Production requires a tested receiver configured from the approved secret
manager. See
[Observability Architecture](architecture/OBSERVABILITY_ARCHITECTURE.md).

## Database and delivery alerts

All REL-004 alerts are read-only signals. In Kubernetes, Prometheus reaches the
minimal unauthenticated listener on service port `metrics`/9090 only from a
namespace labeled `security.daily-ev-news.io/metrics=true`; it cannot reach API
or mutation routes through that listener. For local Compose, the container's
port 9090 is published as loopback-only port 19090 so it cannot collide with the
Prometheus port-forward on 9090. First confirm the direct application sample and
then Prometheus alerts independently:

```bash
curl -fsS http://127.0.0.1:19090/metrics | rg 'daily_ev_news_(reliability_collector_up|mongodb_|outbox_|dead_letters)'
curl -fsS http://127.0.0.1:9090/api/v1/alerts
```

If any `daily_ev_news_reliability_collector_up` series is `0`, treat the related
working-set, lag, outbox, or DLQ value as stale. Inspect redacted application
logs for `reliability_collector_failed`; the log intentionally exposes only the
collector, error class, and bounded driver code.

- Query latency or pool saturation: correlate the alert window with HTTP and
  pipeline rate, checkout failures, and the pool wait queue. Pause nonessential
  bulk work before considering a pool-size change. A larger pool is not a fix
  for slow queries or storage pressure; run `npm run mongo:query-plans` against
  representative volume and retain the plan evidence.
- Working set: confirm sustained WiredTiger cache usage and query latency. Look
  for scan or workload changes before adding memory. Do not add speculative
  indexes without the guarded query and representative plan.
- Disk: inspect the exact MongoDB PVC with
  `kubectl -n daily-ev-news get pvc mongodb-data-mongodb-0`. At 92%, stop
  nonessential ingestion and follow the approved retention/backup process; do
  not delete authoritative collections or outbox rows ad hoc.
- Replication lag: compare member optimes with a read-only `rs.status()` from an
  approved monitoring identity. Stop nonessential bulk work, inspect network,
  disk, elections, and secondary health, and follow the REL-001 failover gate.
- Transaction aborts: correlate aborts with duplicate-key/write-conflict codes,
  primary elections, timeouts, and the initiating use case. Preserve retry and
  idempotency semantics; do not bypass the transaction wrapper.
- Outbox age: check `/health/verbose`, broker readiness, dispatcher status, and
  the `channel` label. Accepted events remain recoverable in MongoDB. Restore
  the broker/dispatcher and allow normal claims to resume; do not insert a
  second event or publish outside the outbox path.
- DLQ: identify the open record and its redacted last error in MongoDB. Replay
  only through the existing audited replay workflow after the failure cause is
  fixed. Acknowledging the alert does not authorize a replay.

An incident is resolved only after the collector is healthy, the triggering
series remains below threshold for its full evaluation window, and any delayed
outbox row is dispatched or any dead letter has an explicit audited lifecycle
outcome. Threshold rationale and limitations are in
[REL-004 Database and Delivery Observability Gates](architecture/REL-004-OBSERVABILITY-GATES.md).

## Security denial alerts

`DailyEvNewsAuthorizationDenialSpike` detects a sustained rise in HTTP 401, 403,
and 429 responses. Correlate the alert window with the structured
`oauth_dpop_auth_rejected`, `internal_auth_rejected`,
`internal_auth_rate_limited`, and passkey error codes. Confirm whether the
traffic is an expected security test or a trusted operator before taking
action.

- Preserve request IDs, bounded route templates, source-network evidence, and
  identity-provider audit records. Never copy bearer tokens, DPoP proofs,
  passkey responses, or secret values into an incident ticket.
- For repeated unauthenticated traffic, apply throttling or blocking at the
  trusted ingress/WAF. Do not broaden trusted-proxy CIDRs, CORS origins, OAuth
  scopes, or passkey origins to clear the alert.
- In a multi-replica deployment, verify that the shared ingress/WAF passkey
  limiter is active. The in-process ceremony limiter is intentionally only a
  bounded single-replica defense and does not aggregate attempts across pods.
- For legitimate clients, verify clock synchronization, canonical public
  origin, issuer/audience/JWKS configuration, DPoP replay behavior, and the
  assigned route scope before changing policy.
- Treat unexplained successful mutations in the same interval as a security
  incident. Reconcile MongoDB audit/outbox records and rotate affected
  credentials through the approved secret-management workflow.

## Run pipeline manually
- Cross-check:
  - `curl http://localhost:8000/pipeline/preflight`
  - `ready=false` is a hard stop. Resolve every item in `blockers`;
    `warnings` describe degraded but recoverable capabilities such as LLM
    fallback or delayed outbox dispatch.
- API:
  - Authenticate with a short-lived internal operator token, or with the
    configured OAuth DPoP pipeline scope.
  - Call `POST /pipeline/operations/prepare` with `operation=trigger`, a unique
    12-120 character `idempotencyKey`, an operator `reason`, and an optional
    bounded `sourceIds` array.
  - Present the returned `confirmationPhrase` to the human. Submit the exact
    phrase and the unchanged command fields to
    `POST /pipeline/operations/accept`. The `/pipeline/run` and
    `/pipeline/run/async` paths are compatibility aliases for this governed
    acceptance step; they do not execute the worker directly.
  - `202` means the authoritative command/audit/outbox transaction committed
    and the stable `runId` was reserved. It does not mean dispatch or execution
    has completed. Follow `GET /pipeline/operations/<command_id>/status`.
  - `forcePost`, output-language/model/provider overrides, URLs, prompts, and
    unknown fields are rejected. Governed manual runs are ingestion-only.
  - `503 pipeline_preflight_blocked` includes the complete safe checklist.
  - Policy conflicts return stable `pipeline_active_*`, `pipeline_cooldown`,
    `pipeline_rate_limited`, idempotency, or confirmation error codes without
    starting work.
- CLI:
  - `cd $REPO_ROOT/nodejs && npm run run:pipeline`

## Source access disablement approval

Source access policy changes are staged and validated separately from the
production source catalog. A canary policy may prove that a disabled source
receives zero connector traffic, but it must not be promoted to production
without an explicit human approval record.

For `GreenCarReports (Scrape)`, fixture-only validation uses policy
`gcr-access-canary-2026-08-11`. It replays bounded HTML, RSS, robots, and HTTP
403 fixtures from `nodejs/tests/fixtures/greenCarReports`; it must not fetch a
live URL, use production data, load runtime secrets, or connect to a broker.

Production activation requires all of the following:

1. A human supplies `approvedBy`, an ISO-8601 `approvedAt`, and a non-secret
   audit signature matching `human-approval:<unique-token>`.
2. The approval is attached to a production source-access policy and the
   focused canary tests are rerun.
3. Source mutation is authorized separately from image build, hot replacement,
   rollout, or deployment. Approval for one action does not authorize another.
4. The deployment gate retains the test evidence and confirms the production
   catalog was not changed before the source-mutation approval.

The audit signature is an explicit approval identifier, not a credential or a
cryptographic identity proof. Do not put a secret, API key, or bearer token in
it.

## Recover a failed run
- API:
  - Prepare `operation=retry_failed_sources` with `originalRunId=<run_id>` via
    `POST /pipeline/operations/prepare` and obtain fresh human confirmation.
  - Submit the same idempotency key/reason and exact phrase to
    `POST /pipeline/runs/<run_id>/recover`. Do not send `sourceIds`; the service
    derives them exclusively from persisted failed outcomes.

## Governed local pipeline MCP

Use `daily_ev_pipeline_ops` when a local MCP client needs the same durable
command acceptance with native form elicitation and progress notifications.
Export a short-lived internal operator token only into the MCP launcher
environment, enable the disabled-by-default project registration, and start the
API with MongoDB, outbox delivery, broker, and pipeline operations dispatcher
available.

- Read-only validation: `cd nodejs && npm run smoke:mcp:pipeline-operations`
- Guardrails: `cd nodejs && npm run mcp:pipeline-operations:guardrails`
- Deterministic UAT: `cd nodejs && npm run test:uat:pipeline-operations`
- Never set `PIPELINE_MCP_INDUCE=true` together with
  `PIPELINE_MCP_CONFIRM_MUTATIONS=true` unless a human explicitly intends to
  accept a real ingestion-only command.
- For broker delay, reuse the same idempotency key and inspect status; do not
  create parallel commands. For `partial`, use the retry tool so the server—not
  the client—derives the failed source set.

Detailed setup and failure codes are in
[Pipeline Operations MCP](PIPELINE_OPERATIONS_MCP.md).

- Operational checks:
- MongoDB HA 3-member Compose & K8s drills: see [MongoDB HA Drills Runbook](runbooks/mongodb-ha-drills.md) (`./scripts/drill-mongo-ha.sh --mode compose`)
- MongoDB reconciliation: `cd nodejs && npm run mongo:reconcile`
- MongoDB query plans: `cd nodejs && npm run mongo:query-plans`
- MongoDB distribution policy: `cd nodejs && npm run mongo:distribution-policy`
- MongoDB live distribution readiness: `cd nodejs && npm run mongo:distribution-readiness`
- Storage decommission guard: `cd nodejs && npm run storage:guardrails`
- Documentation and diagram parity: `cd nodejs && npm run docs:guardrails`
- Principles check: `node scripts/verify_principles.mjs`
- Node-only guard + coverage gate: `cd nodejs && npm run test:node-only`
- Workflow UAT suite: `cd nodejs && npm run test:uat`
- Local core check (not full GitHub CI parity): `make ci-local`
- Compose smoke: `make compose-smoke`

## Stop services
- Local process: `Ctrl+C`
- Docker: `docker compose down`
- Cluster: `./scripts/cluster-down.sh`

## Native macOS MongoDB for DEN (ADR-0030)

- Setup (idempotent): `deploy/native-mongo/setup.sh`; migrate from a container: `deploy/native-mongo/migrate.sh <container>`.
- Service: `brew services list | grep mongodb-community@8.0`; restart: `brew services restart mongodb/brew/mongodb-community@8.0`; log: `/opt/homebrew/var/log/mongodb/mongo.log`.
- Secrets: macOS keychain items `den-mongo-admin`, `den-mongo-den`, `den-mongo-keyfile`; TLS/keyfile under `~/.den-mongo` (never commit). Server cert expires after 365 days: delete `~/.den-mongo/tls/server.pem` and rerun `setup.sh`.
- Health: `mongosh --tls --tlsCAFile ~/.den-mongo/ca/ca.pem "mongodb://127.0.0.1:27017/?directConnection=true" --eval 'db.hello().isWritablePrimary'` returns an auth-required error until you authenticate; do not paste passwords on the command line.
- Start order after reboot: mongod (brew services, essential) then `deploy/local-deliverable` stack.
- Rollback to containerized Mongo: see ADR-0030 (`--profile rollback-mongo`).

