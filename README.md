# Daily EV News Agent

Primary runtime is now **Node.js** (`/nodejs`) with a local web dashboard and API.

## Current status
- Node.js stack is the only supported runtime.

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
npm run prisma:generate
npm run prisma:push
npm run seed
npm run dev
```

Open:
- API health: [http://localhost:8000/health](http://localhost:8000/health)
- Dashboard: [http://localhost:8000/dashboard/](http://localhost:8000/dashboard/)

## Decoupled SPA + Keycloak (OAuth2.1 + PKCE + DPoP)

UI is now available as a separate SPA microservice in `$REPO_ROOT/ui`.

1. Start Keycloak + UI:
```bash
cd $REPO_ROOT
docker compose -f docker-compose.auth-ui.yml up --build
```
2. Start API with DPoP protection enabled:
```bash
cd $REPO_ROOT/nodejs
cp .env.example .env
export OAUTH2_DPOP_ENABLED=true
export OAUTH2_ISSUER_URL=http://127.0.0.1:8080/realms/daily-ev
export OAUTH2_AUDIENCE=daily-ev-api
export SERVE_DASHBOARD_STATIC=false
npm run dev
```
3. Open SPA: [http://localhost:5173](http://localhost:5173)

Implemented lifecycle manager: SPA `ApiTokenManager` handles callback token capture, storage, expiry checks, refresh-token renewal, DPoP proof injection, nonce retries, and 401 retry with refresh.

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
- bundled local LLM mock on `http://localhost:8081` (OpenAI-compatible + Ollama-compatible endpoints for health/smoke runs)

## Cluster boot (App + Turkish Gemma)

This starts two separate Dockerized services as one cluster:
- `app` (Node API + dashboard)
- `llm-gemma` (llama.cpp server with Turkish Gemma GGUF)

Prerequisite: local GGUF model exists (default path):
`$REPO_ROOT/nodejs/.runtime/models/ytu-ce-cosmos/Turkish-Gemma-9b-T1/gguf/model-q4_k_m.gguf`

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
- Newsletter document lifecycle in local NoSQL:
  document-level `draft -> authorized -> posted` (+ `manual_posted`, `deleted`),
  with per-language variant flow `draft -> preauth -> authorized -> posted`.
- Dashboard pages for sources, history, observability/charts, logs, and runtime config/secrets.

## CI/CD
- GitHub Actions workflows:
- `CI`: uses Node 24 LTS + npm cache, runs principles verification, Prisma generate/push (SQLite), `npm test`, `npm run test:tdd:services` (service coverage guards), `npm run build`, in-job UAT workflow smoke (`npm run test:uat` against a local app + local LLM mock), Docker build, and compose smoke.
  - `Release Images`: builds and publishes the Node image to GHCR for `linux/amd64` and `linux/arm64`.
  - `Secret Scan`: gitleaks scanning.
- Local workflow UAT: `cd nodejs && npm run test:uat` (writes report to `.runtime/uat-workflows-report.json`).
- Gitpod + ChatGPT Atlas UAT shortcut: `cd nodejs && GITPOD_WORKSPACE_URL=https://<workspace>.gitpod.io ATLAS_API_KEY=... npm run test:uat:gitpod:atlas`.
- Note: CI sets `DATABASE_URL` to an ephemeral SQLite file so Prisma commands work without secrets.
- Branch naming is enforced in CI (`scripts/check_branch_naming.mjs`).
- Repository anonymity/security literal hygiene is enforced in CI (`scripts/check_repo_hygiene.mjs`) to block absolute user paths, external emails, and secret-like literals.
- Dependency guardrail check: `node scripts/check_dependency_guardrails.mjs` (enforces allowlist + forbidden dependency policy + inventory/policy coverage from `nodejs/config/dependency-inventory.json`).
- Architecture boundary check: `node scripts/check_architecture_boundaries.mjs` (enforces low-coupling domain boundaries).
- Boundary checklist check: `node scripts/check_boundary_checklist.mjs` (blocks route->repository and cross-domain repository coupling).
- DDD/Hex anti-pattern guardrail check: `node scripts/check_ddd_hex_guardrails.mjs` (blocks new generic `utils/helpers` anti-patterns inside bounded contexts).

## Migration documents
- Node docs index: `$REPO_ROOT/nodejs/docs/README.md`
- Node C4 Tier 2 application architecture: `$REPO_ROOT/nodejs/docs/C4_TIER2_APPLICATION.md`
- Node use-case/workflow sequence diagrams: `$REPO_ROOT/nodejs/docs/USE_CASE_SEQUENCE_DIAGRAMS.md`
- Node architecture and UML: `$REPO_ROOT/nodejs/docs/ARCHITECTURE_UML.md`
- Node API catalogue: `$REPO_ROOT/nodejs/docs/API_CATALOGUE.md`
- Node integration map: `$REPO_ROOT/nodejs/docs/INTEGRATION_MAP.md`
- Node dependency map: `$REPO_ROOT/nodejs/docs/DEPENDENCY_MAP.md`
- Node implementation documentation: `$REPO_ROOT/nodejs/docs/IMPLEMENTATION_DOCUMENTATION.md`
- Node data journey: `$REPO_ROOT/nodejs/docs/DATA_JOURNEY.md`
- Node runtime operations: `$REPO_ROOT/nodejs/docs/RUNTIME_OPERATIONS.md`
- Node deployment guide: `$REPO_ROOT/nodejs/docs/DEPLOYMENT_GUIDE.md`
- Node CI/CD guide: `$REPO_ROOT/nodejs/docs/CI_CD.md`
- Repo security/anonymity plan: `$REPO_ROOT/docs/REPO_SECURITY_ANONYMITY_PLAN.md`
- Node security RBAC/token guide: `$REPO_ROOT/nodejs/docs/SECURITY_RBAC_TOKEN_MANAGEMENT.md`
- Node security architecture UML: `$REPO_ROOT/nodejs/docs/SECURITY_ARCHITECTURE_UML.md`
- Node diagram sources (PlantUML): `$REPO_ROOT/nodejs/docs/diagrams/README.md`
- Node runbook: `$REPO_ROOT/nodejs/README.md`
- Node UAT workflow inventory: `$REPO_ROOT/nodejs/docs/UAT_WORKFLOWS.md`
- CPO pricing engine implementation guide: `$REPO_ROOT/docs/CPO_PRICING_ENGINE_HOW_IT_WORKS.md`
- DDD + hexagonal microservices refactor plan: `$REPO_ROOT/docs/DDD_HEX_MICROSERVICES_REFACTOR_PLAN.md`

## Dashboard URL
- Start API/server with `npm run dev` in `/nodejs`
- Open `http://localhost:8000/dashboard/`
