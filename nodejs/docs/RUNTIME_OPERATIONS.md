# Runtime Operations

This document describes how the Node runtime behaves in development and production-like local operation.

## 1) Runtime Topology

Single process:

- Express server (`src/server.ts`)
- API router (`src/routes/api.ts`)
- Scheduler (`src/services/scheduler.ts`)
- Prisma client (`src/db/client.ts`)
- Static dashboard files (`public/dashboard`)

### Startup Sequence

```mermaid
sequenceDiagram
    participant Proc as Node Process
    participant Prisma
    participant Sched as Scheduler
    participant HTTP as Express/HTTP

    Proc->>Prisma: prisma.$connect()
    Proc->>Sched: startScheduler()
    Proc->>HTTP: app.listen(host, port)
    HTTP-->>Proc: server_started
```

## 2) Data and File Paths

Primary local stores:

- SQLite (Prisma 7): `DATABASE_URL` (default `file:./prisma/data/ev_news_node.db`)
- Newsletter NoSQL JSON: `.runtime/newsletter_documents.json`
- Runtime logs/screenshots/etc: `.runtime/`

Important note:

- With Prisma + SQLite, relative `file:` paths are resolved from Prisma schema context.
- In current setup, the active DB commonly appears at:
  - `nodejs/prisma/data/ev_news_node.db`
- Docker deployments must persist `/app/prisma/data` for the SQLite database; `/app/data` is used for catalog/static data.

## 3) Core Commands

From `$REPO_ROOT/nodejs`:

```bash
npm install
npm run prisma:generate
npm run prisma:push
npm run seed
npm run dev
```

Production-like:

```bash
npm run build
npm run start
```

One-off pipeline:

```bash
npm run run:pipeline
```

Guardrail-aligned dummy seed + admin bootstrap:

```bash
RUNTIME_SECRETS_MASTER_KEY='replace-with-secret-manager-value' \
INIT_ADMIN_PASSWORD='ChangeMe!123' \
npm run init:dummy-admin -- --articles=36 --admin-username=internal-admin
```

Bootstrap script behavior:

1. Seeds dummy sources/raw items/articles and optional pipeline run logs.
2. Persists internal auth password hash and JWT secret via encrypted `RuntimeSecret` records.
3. Avoids local secret-file writes and plaintext secret output.

## 4) Health and Observability

### 4.1 Health Endpoints

- `GET /health`
  - basic liveness
- `GET /health/verbose`
  - deep probes for DB, scheduler, newsletter store, providers, and integrations

### 4.2 Verbose Health Checks

Typical check IDs:

- `database.prisma`
- `scheduler.cron`
- `storage.newsletter_store`
- `connectors.sources`
- `pipeline.latest_run`
- `sanity.scraper`
- `sanity.news_converter`
- `llm.openai`
- `llm.xai`
- `llm.huggingface`
- `llm.local`
- `llm.ollama`
- `integration.x.read`
- `integration.x.post`
- `integration.serper`

### 4.3 Metrics and Logs

- `GET /system/metrics?days=14`
- `GET /system/recovery?days=14`
- `GET /system/logs/recent?limit=100&level=...&step=...&sourceId=...`
- `GET /pipeline/runs/:runId/logs/page`

Verbose mode:
- Set `LOG_LEVEL=verbose` (or `debug`/`trace`) to enable detailed API request logs and Prisma query/transaction logs.
- Set `LOG_LEVEL=info` or higher to reduce verbosity.

## 5) Scheduler Behavior

- Cron expression: `${DAILY_POST_MINUTE_UTC} ${DAILY_POST_HOUR_UTC} * * *` in UTC.
- Trigger type persisted as `scheduled`.
- Scheduler status available through `schedulerStatus()` and `/health/verbose`.

## 6) Runtime Configuration and Secrets

API-managed runtime params:

- `GET /system/config`
- `PUT /system/config/:key`

Internal auth lifecycle (private-only API):

- `POST /authenticate` with `{ username, password }`
- `POST /logout` with `Authorization: Bearer <token>`
- `GET /business` with `Authorization: Bearer <token>` (secured smoke endpoint)
- `GET /auth/policy` with `Authorization: Bearer <token>` (token/session policy snapshot)

Secrets:

- `GET /system/secrets`
- `PUT /system/secrets/:key`
- `DELETE /system/secrets/:key`

Security defaults (CMMI-aligned operational controls):

- `SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH=true` protects `/system/config` and `/system/secrets`.
- JWT uses short TTL (`INTERNAL_AUTH_TOKEN_TTL_SECONDS`) plus DB-backed active/inactive lifecycle by `jti`.
- Failed auth throttling with temporary lockout:
  - `INTERNAL_AUTH_MAX_FAILED_ATTEMPTS`
  - `INTERNAL_AUTH_LOCKOUT_SECONDS`
  - `INTERNAL_AUTH_MIN_RESPONSE_MS` (timing hardening)
- Per-client `/authenticate` rate limit (defense-in-depth):
  - `INTERNAL_AUTH_RATE_LIMIT_WINDOW_SECONDS`
  - `INTERNAL_AUTH_RATE_LIMIT_MAX_REQUESTS`
  - `INTERNAL_AUTH_RATE_LIMIT_BLOCK_SECONDS`
- Network boundary enforcement for internal endpoints:
  - `INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK=true` blocks public IPs (loopback/private ranges only).
- Security headers and `Cache-Control: no-store` are applied for internal auth/config/secrets routes.
- Auth failures return `WWW-Authenticate` (401) and `Retry-After` (429 when available) to standardize client handling.
- Secrets are stored in DB-backed runtime records (encrypted at rest) and listed with masked previews only.
- Configure `RUNTIME_SECRETS_MASTER_KEY` in environment (shell/secret manager, not `.env`) to enable decrypt/hydrate on boot.

Config updates are persisted to `.env`.
Secret updates are persisted to the `RuntimeSecret` DB table and loaded into runtime memory.

## 7) Pipeline Runtime Detail

Main stages and emitted logs:

1. ingestion
2. normalization
3. enrichment
4. dedup
5. post_generation

Each stage emits:

- `level`
- `step`
- `message`
- optional `durationMs`
- optional structured `payloadJson`

## 8) Newsletter Runtime Lifecycle

Document-level lifecycle:

- `draft -> authorized -> posted`
- plus: `manual_posted`, `deleted`

Variant-level lifecycle (per language):

- `draft -> preauth -> authorized -> posted`

Runtime behavior:

- Pipeline and refine actions set variant to `preauth`.
- Approval can target specific `collectionId + language`.
- Posting to X requires language variant `authorized`.
- X publish failure returns error and keeps document authorized draft.

## 9) Common Operational Playbooks

### 9.1 API not reachable

1. Check process and port:
   - `lsof -i :8000`
2. Check basic health:
   - `curl http://127.0.0.1:8000/health`
3. If needed:
   - restart server (`npm run dev` or `npm run start`)

### 9.2 Provider failures (translation/post generation)

1. `GET /health/verbose`
2. Confirm:
   - `LLM_PROVIDER`
   - provider key exists in secrets
3. Retry refine/post operation

### 9.3 X posting fails

Expected with missing credentials:

- `integration.x.post` in health shows warning
- Post endpoint returns detail error
- Document remains authorized and not posted

### 9.4 Scrape source returns empty

1. Inspect source config (`/sources`)
2. Review ingestion warnings/errors in run logs
3. Validate selector/allow/deny patterns
4. Verify robots/network access and optional JS rendering

## 10) Runtime Diagram (Request + Background)

```mermaid
flowchart TD
    subgraph APIProcess["Node Runtime"]
      HTTP["Express HTTP"]
      Cron["node-cron Scheduler"]
      Core["Services Layer"]
      DB["Prisma/SQLite"]
      JSON["Newsletter NoSQL JSON"]
    end

    Dashboard["Dashboard Browser"] --> HTTP
    Cron --> Core
    HTTP --> Core
    Core --> DB
    Core --> JSON
```

## 11) Operational Baseline Checklist

- `.env` exists and required keys are set.
- `npm run prisma:push` completed.
- `/health` is `ok`.
- `/health/verbose` has no `fail` checks.
- At least one enabled source exists.
- Pipeline run produces `PipelineRun` and `PipelineLog` records.
