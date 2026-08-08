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

## Local start (Docker)
1. `cp nodejs/.env.example nodejs/.env`
2. `docker compose up --build`

## Cluster start (Docker, separate app + Gemma LLM)
1. Ensure GGUF exists:
   `nodejs/.runtime/models/ytu-ce-cosmos/Turkish-Gemma-9b-T1/gguf/model-q4_k_m.gguf`
2. `./scripts/cluster-up.sh`
3. Stop with `./scripts/cluster-down.sh`

## Verify system health
- API health: `curl http://localhost:8000/health`
- API verbose health: `curl http://localhost:8000/health/verbose`
- Dashboard: `http://localhost:8000/dashboard/`

## Local Qwen 3.5 workflow

The `local-sentinel` Kubernetes overlay routes these bounded workflows through
host Ollama `qwen3.5:latest`:

- enrichment: advisory summary, impacts, risk flags, and confidence under
  `extractedFacts.ai_analysis`; deterministic facts, taxonomy, and ranking stay authoritative;
- dedup: AI is called only for deterministic `ambiguous` pairs and must exceed
  the configured confidence threshold; failures keep the deterministic result;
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
  -d '{"model":"qwen3.5:latest","prompt":"Return OK only","stream":false,"think":false}'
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
trace and proposal records remain read-only for incident review. An
`approved_for_sandbox` proposal is not deployed code; no runtime patch executor
exists.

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

## Observability incident triage

1. Open Alertmanager at `http://127.0.0.1:9093` and identify the firing rule,
   labels, start time, and runbook link.
2. Open the `Daily EV News Agent - Service Overview` Grafana dashboard and
   confirm request rate, 5xx ratio, p95 latency, and pod restarts.
3. Follow an exemplar or `trace_id` into Tempo, then use the trace-to-logs link
   to inspect redacted Loki records for the same request.
4. Compare the failure window with Kubernetes warning events and dependency
   readiness in Headlamp or `kubectl`.
5. Apply the smallest bounded fix, run focused tests and `npm run verify:fast`,
   then verify that the alert resolves and the SLI recovers.

The local Alertmanager receiver intentionally has no external delivery target.
Production requires a tested receiver configured from the approved secret
manager. See
[Observability Architecture](architecture/OBSERVABILITY_ARCHITECTURE.md).

## Run pipeline manually
- API:
  - `curl -X POST http://localhost:8000/pipeline/run -H 'Content-Type: application/json' -d '{"forcePost":false}'`
  - `curl -X POST http://localhost:8000/pipeline/run/async -H 'Content-Type: application/json' -d '{"forcePost":false,"outputLanguage":"tr"}'`
- CLI:
  - `cd $REPO_ROOT/nodejs && npm run run:pipeline`

## Recover a failed run
- API:
  - `curl -X POST http://localhost:8000/pipeline/runs/<run_id>/recover`

## Operational checks
- MongoDB reconciliation: `cd nodejs && npm run mongo:reconcile`
- MongoDB query plans: `cd nodejs && npm run mongo:query-plans`
- MongoDB distribution policy: `cd nodejs && npm run mongo:distribution-policy`
- MongoDB live distribution readiness: `cd nodejs && npm run mongo:distribution-readiness`
- Storage decommission guard: `cd nodejs && npm run storage:guardrails`
- Documentation and diagram parity: `cd nodejs && npm run docs:guardrails`
- Principles check: `node scripts/verify_principles.mjs`
- Node-only guard + coverage gate: `cd nodejs && npm run test:node-only`
- Workflow UAT suite: `cd nodejs && npm run test:uat`
- Full local CI pass: `make ci-local`
- Compose smoke: `make compose-smoke`

## Stop services
- Local process: `Ctrl+C`
- Docker: `docker compose down`
- Cluster: `./scripts/cluster-down.sh`
