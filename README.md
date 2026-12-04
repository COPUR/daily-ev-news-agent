# Daily EV News Agent

Primary runtime is now **Node.js** (`/nodejs`) with a local web dashboard and API.

## Current status

- Node.js is the only supported application runtime.
- MongoDB 8 is the sole authoritative persistence stack. Application write
  paths use Mongoose 9; the isolated read-only MCP adapter uses the native
  MongoDB driver with explicit projections.
- The local Kubernetes manager is Docker Desktop (`docker-desktop` context,
  kind-backed); the repository does not create a separate kind cluster.
- Kubernetes data lives on PVC `mongodb-data-mongodb-0`, mounted at `/data/db` in
  `mongodb-0`. Application pods have no database-file or JSON-authority mount.
- Prisma, SQLite, and local JSON authorities are decommissioned and blocked by
  `npm run storage:guardrails`.

## Compliance defaults
- Respect `robots.txt` and site terms. Use a polite `USER_AGENT` and rate limiting (`REQUEST_RATE_LIMIT_SECONDS`).
- Do not bypass paywalls or authentication.
- X/Twitter ingestion and posting use the official API. If tokens are not configured, the connector is disabled and surfaced as unconfigured in `/health/verbose`.
- Never hardcode secrets in code or commit them. Manage secrets via the dashboard "Config & Secrets" panel (`/system/secrets`) with DB-backed storage and masked previews; do not persist real secrets in `.env` files.

## Local run (without Docker)

```bash
cd $REPO_ROOT/nodejs
cp .env.example .env
npm install
npm run storage:guardrails
npm run mongo:indexes
npm run seed
npm run dev
```

Open:
- API health: [http://localhost:8000/health](http://localhost:8000/health)
- Dashboard: [http://localhost:8000/dashboard/](http://localhost:8000/dashboard/)

## Antigravity IDE

Open [`daily-ev-news-agent.code-workspace`](daily-ev-news-agent.code-workspace)
in Antigravity IDE. The included tasks and launch profiles run the API and SPA
with Node 24, start local MongoDB and the LLM mock, and support TypeScript
breakpoints for the API, UI, and Vitest. See
[`docs/ANTIGRAVITY_LOCAL_DEBUG.md`](docs/ANTIGRAVITY_LOCAL_DEBUG.md) for setup,
debug profiles, and secret-handling constraints.

## Decoupled SPA + Keycloak (OAuth2.1 + PKCE + DPoP)

UI is now available as a separate SPA microservice in `$REPO_ROOT/ui`.

1. Start Keycloak + UI:
```bash
cd $REPO_ROOT
export KEYCLOAK_ADMIN_USERNAME="local-bootstrap-admin"
export KEYCLOAK_ADMIN_PASSWORD="$(openssl rand -base64 32)"
export KEYCLOAK_DB_PASSWORD="$(openssl rand -base64 32)"
docker compose -f docker-compose.auth-ui.yml up --build
```
2. Start API with DPoP protection enabled:
```bash
cd $REPO_ROOT/nodejs
cp .env.example .env
export OAUTH2_DPOP_ENABLED=true
export OAUTH2_PUBLIC_ORIGIN=http://127.0.0.1:8000
export OAUTH2_ISSUER_URL=http://127.0.0.1:8080/realms/daily-ev
export OAUTH2_AUDIENCE=daily-ev-api
export SERVE_DASHBOARD_STATIC=false
npm run dev
```
3. Open SPA: [http://localhost:5173](http://localhost:5173)

The imported `daily-ev-spa` client is public and permits only authorization
code + PKCE S256. It requires DPoP-bound tokens, has `news:read` as its only
application scope plus Keycloak's non-consent `basic` subject-claim scope, and
does not enable direct grants, implicit flow, service accounts, or full
realm-role inheritance. The Compose stack is development-only.

To exercise the complete contract with a real pinned Keycloak 26.7 container,
run the isolated integration gate. It generates bootstrap and database
credentials in process, creates a direct-grant client and user only for the
test, validates the returned DPoP token and `cnf.jkt`, sends it through the
project OAuth middleware on `/articles/page`, verifies replay rejection, and
then removes the ephemeral Compose volume:

```bash
cd $REPO_ROOT/nodejs
npm ci
npm run test:integration:keycloak-dpop
```

Implemented lifecycle manager: SPA `ApiTokenManager` handles callback token capture, memory-only retention, expiry checks, refresh-token renewal, DPoP proof injection, nonce retries, and 401 retry with refresh. Access/refresh/ID tokens and the non-exportable DPoP private key are never serialized to browser storage; a page reload therefore requires a new login.

For long local-news prompts (3+ pages), run local ytu model with larger context:

```bash
cd $REPO_ROOT/nodejs
PORT=11434 HOST=127.0.0.1 QUANT=Q8_0 CTX_SIZE=8192 REASONING_BUDGET=0 ./scripts/local_turkish_gemma_t1.sh start
```

Then in dashboard:
- `LLM Editor` tab: paste long text and use chunking.
- `Local LLM` tab: provider `local`, model `ytu-ce-cosmos/Turkish-Gemma-9b-T1 (local)`.

## Local run (Docker)

```bash
cd $REPO_ROOT/nodejs
cp .env.example .env
docker compose up --build
```

Compose starts:
- API on `http://localhost:8000`
- MongoDB 8 as a single-node replica set on `mongodb://127.0.0.1:27017`
- Redpanda as a single-node Kafka-compatible local delivery broker on
  `127.0.0.1:9092`, with declared topics bootstrapped before the API starts
- bundled local LLM mock on `http://localhost:8081` (OpenAI-compatible + Ollama-compatible endpoints for health/smoke runs)

The API includes a normalized, read-only EPDK station facade at
`http://localhost:8000/epdk` and `http://localhost:8000/api/epdk`. It is not a
transparent `/sarjet/api` proxy, and this repository does not start an HTTPS
listener on port 9443. Its guarded outbound requests call EPDK production without
an API token or TLS client credential. A production `403 Forbidden` means the
request reached EPDK's HTTP edge but was denied by upstream policy; APK signing
material is not a reusable TLS client credential. See the
[security analysis](docs/EPDK_STATION_API_SECURITY_ANALYSIS.md).

## Local Kubernetes

The local profile targets the active `docker-desktop` Kubernetes context. Docker
Desktop uses kind internally as its cluster provider. The profile deploys MongoDB
8 as a replica-set StatefulSet with a persistent claim, plus the Node application
and a local LLM compatibility service.

```bash
./scripts/k8s-local-up.sh
kubectl -n daily-ev-news port-forward service/daily-ev-news-agent 8000:8000
```

Open `http://127.0.0.1:8000/dashboard/`. The deployment guide, operational
boundaries, and state-resilience diagram are in:

- [`k8s/README.md`](k8s/README.md)
- [`docs/architecture/KUBERNETES_STATE_RESILIENCE.md`](docs/architecture/KUBERNETES_STATE_RESILIENCE.md)

## Cluster boot (App + Turkish Gemma)

This starts two separate Dockerized services as one cluster:
- `app` (Node API + dashboard)
- `llm-gemma` (llama.cpp server with Turkish Gemma GGUF)

Prerequisite: local GGUF model exists (default path, not committed):
`nodejs/.runtime/models/ytu-ce-cosmos/Turkish-Gemma-9b-T1/gguf/model-q4_k_m.gguf`

Boot all at once:

```bash
cd $REPO_ROOT
./scripts/cluster-up.sh
```

Stop:

```bash
cd $REPO_ROOT
./scripts/cluster-down.sh
```

Optional overrides:
- `LLM_MODEL_FILE=/abs/path/to/model.gguf`
- `APP_HOST_PORT=8000`
- `LLM_HOST_PORT=8081`
- `CLUSTER_PROJECT_NAME=daily-ev-news-cluster`

## What the Node implementation provides
- Multi-source ingestion: RSS, scrape (HTML/optional JS), X API, Grok-based discovery.
- Enrichment: full-text extraction, fact extraction, optional related links (Serper).
- Dedup/clustering with URL normalization + title + SimHash + embedding similarity.
- Ranking priority:
  `Tesla > Hypercars > NVIDIA > Openpilot > BYD > AV > Vehicle Software > BMS > Battery > SDV > EV > Other`.
- Exactly one daily post per day (Markdown + plain text, `en`/`tr`).
- Newsletter document lifecycle in MongoDB:
  document-level `draft -> authorized -> posted` (+ `manual_posted`, `deleted`),
  with per-language variant flow `draft -> preauth -> authorized -> posted`.
- Dashboard pages for sources, history, observability/charts, logs, and runtime config/secrets.
- Read-only local Business Intelligence MCP for Codex queries over minimized
  scraped-news, daily-brief, and pipeline-report contracts, with guarded logging
  and request-scoped monotonic progress.
- Separate Editorial HITL MCP with client-controlled Sampling for guarded news
  localization/translation/homologation, bounded live stage notifications,
  human review, and immutable per-news X publication.
- Separate local Pipeline Operations MCP with verified operator identity,
  digest-bound form confirmation, transactional receipt/audit/outbox command
  acceptance, event-gated dispatch, immutable failed-source retry, and
  ingestion-only execution.

## Query Business News from Codex

The trusted project includes `.codex/config.toml`, which registers the local
STDIO server `daily_ev_business`. Build the runtime, ensure MongoDB is reachable,
then restart the local Codex client or start a new task:

```bash
./scripts/ide/npm24.sh --prefix ./nodejs run build
./scripts/mcp-business-intelligence.sh
```

The second command is a manual protocol entrypoint and normally remains managed
by Codex. It exposes only read-only tools; it cannot publish, edit sources,
access secrets, run code, or call models. Do not store credential-bearing Mongo
URIs in `.codex/config.toml`. See
[`docs/BUSINESS_INTELLIGENCE_MCP.md`](docs/BUSINESS_INTELLIGENCE_MCP.md).

Tesla X drafts use the separate `daily_ev_editorial_hitl` server. It prepares
only `pending_approval` records through local Qwen, requires one MCP form for
approve/reject, and requires a second hash-bound form before X publication. See
[`docs/EDITORIAL_HITL_MCP.md`](docs/EDITORIAL_HITL_MCP.md).

Governed manual ingestion uses the disabled-by-default
`daily_ev_pipeline_ops` registration. Supply a short-lived internal operator
token at process launch, then use the four-tool preview/trigger/status/retry
workflow; no token value belongs in project configuration. See
[`docs/PIPELINE_OPERATIONS_MCP.md`](docs/PIPELINE_OPERATIONS_MCP.md).

## CI/CD

- `CI`: uses Node 24 LTS + npm cache, starts a MongoDB replica set, synchronizes
  indexes, runs documentation/storage/architecture/distribution guardrails,
  `npm test`, service coverage checks, a clean build, UAT, image build, and
  Compose smoke.
  - `Release Images`: packages and publishes the Node image to GHCR for
    `linux/amd64` and `linux/arm64` only after the complete CI, CodeQL, and
    gitleaks reusable gates pass for a commit that exactly equals the current
    `master`/`main` tip and whose active GitHub rules require review/checks and
    prevent force-push/deletion; an older tagged ancestor is rejected. Platform
    builds are pushed without tags by digest, assembled once, scanned for both
    architectures, ARM64-smoked, signed and provenance-attested, then the same
    verified digest is promoted to non-overwritable release/SHA locators. It
    never publishes `latest` and does not deploy an environment. The registry
    digest is the immutable deployment identity; every tag remains only a
    locator.
  - `CodeQL` and `Secret Scan`: independently triggered security scans that are
    also exact-revision release-admission gates.
- Local workflow UAT: `cd nodejs && npm run test:uat` (writes report to `.runtime/uat-workflows-report.json`).
- Gitpod + ChatGPT Atlas UAT shortcut: `cd nodejs && GITPOD_WORKSPACE_URL=https://<workspace>.gitpod.io ATLAS_API_KEY=... npm run test:uat:gitpod:atlas`.
- MongoDB migration, data reconciliation, query-plan, and decommission evidence is in [`docs/architecture/MONGODB_MIGRATION_REPORT.md`](docs/architecture/MONGODB_MIGRATION_REPORT.md).
- Branch naming is enforced in CI (`scripts/check_branch_naming.mjs`).
- Repository anonymity/security literal hygiene is enforced in CI (`scripts/check_repo_hygiene.mjs`) to block absolute user paths, external emails, and secret-like literals.
- Dependency guardrail check: `node scripts/check_dependency_guardrails.mjs` (enforces allowlist + forbidden dependency policy + inventory/policy coverage from `nodejs/config/dependency-inventory.json`).
- Architecture boundary check: `node scripts/check_architecture_boundaries.mjs` (enforces low-coupling domain boundaries).
- Boundary checklist check: `node scripts/check_boundary_checklist.mjs` (blocks
  configured route→repository and cross-domain patterns, but does not yet catch
  every direct model import; `DDD-EDA-029` tracks that gap).
- DDD/Hex anti-pattern guardrail check: `node scripts/check_ddd_hex_guardrails.mjs` (blocks new generic `utils/helpers` anti-patterns inside bounded contexts).

## Documentation

- [Documentation index](docs/README.md)
- [DDD and hexagonal architecture consolidation](docs/DDD_HEX_MICROSERVICES_REFACTOR_PLAN.md)
- [Proposed Go native AWS serverless repository plan](docs/GO_AWS_SERVERLESS_REPOSITORY_PLAN.md)
- [Complete proposed AWS serverless architecture package](docs/aws-serverless/README.md)
- [Node runtime documentation](nodejs/docs/README.md)
- [Current Node PlantUML sources and rendered diagrams](nodejs/docs/diagrams/README.md)
- [Proposed AWS serverless PlantUML sources and rendered diagrams](docs/aws-serverless/diagrams/README.md)
- [MongoDB migration and decommission report](docs/architecture/MONGODB_MIGRATION_REPORT.md)
- [MongoDB-native persistence decision](docs/architecture/ADR-0010-MONGODB-NATIVE-PERSISTENCE.md)
- [Observability architecture and SLOs](docs/architecture/OBSERVABILITY_ARCHITECTURE.md)
- [Business Intelligence MCP](docs/BUSINESS_INTELLIGENCE_MCP.md)
- [Read-only MCP architecture decision](docs/architecture/ADR-0015-READ-ONLY-BUSINESS-INTELLIGENCE-MCP.md)
- [Editorial HITL MCP](docs/EDITORIAL_HITL_MCP.md)
- [Editorial HITL MCP architecture decision](docs/architecture/ADR-0016-EDITORIAL-HITL-MCP.md)
- [Client-controlled MCP Sampling decision](docs/architecture/ADR-0018-CLIENT-CONTROLLED-MCP-SAMPLING.md)
- [MCP Roots and stateful HTTP decision](docs/architecture/ADR-0020-MCP-ROOTS-AND-STATEFUL-STREAMABLE-HTTP.md)
- [Governed Pipeline Operations MCP decision](docs/architecture/ADR-0021-GOVERNED-PIPELINE-OPERATIONS-MCP.md)
- [Governed Pipeline Operations MCP usage](docs/PIPELINE_OPERATIONS_MCP.md)
- [EPDK station API security analysis](docs/EPDK_STATION_API_SECURITY_ANALYSIS.md)
- [Direct-production EPDK Postman guide](postman/README.md)
- [Local Kubernetes deployment](k8s/README.md)

## Dashboard URL
- Start API/server with `npm run dev` in `/nodejs`
- Open `http://localhost:8000/dashboard/`
