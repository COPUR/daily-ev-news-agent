# Daily EV News Agent (Node.js)

Local-first EV/SDV/Battery news agent implemented in Node.js.

## Stack
- Node.js 24.15+ LTS (24.20.0 pinned in CI and containers)
- ExpressJS API + static dashboard
- Mongoose 9 with MongoDB 8
- MongoDB replica-set authority with native ObjectId references and transactions
- `node-cron` scheduler
- Optional LLM providers: OpenAI, Ollama, Hugging Face, xAI (Grok)

## Key capabilities
- Ingestion: RSS, scrape (HTML + optional JS rendering), X API, Grok source.
- Expanded source catalog seeded for EV/AV/Tesla/AI signals (Tesla/AV + OpenAI/NVIDIA/HF + policy/research feeds).
- 2026 taxonomy packs for Reasoning Models + Physical AI (NVIDIA/Tesla/OpenAI/General) with per-source signal scoring.
- Enrichment: full-text extraction, key facts, optional related links via Serper.
- Enrichment persists native `signals`, `jargonScore`, `trendPack`, and `is2026Trend` fields.
- Optional advisory LLM analysis persists only bounded, normalized metadata under
  `extractedFacts.ai_analysis`; it cannot change deterministic facts, taxonomy, ranking, approval, or publishing.
- Content domain boundary: normalization + enrichment run through `src/services/content/application.ts` with invariant checks.
- Article status transitions are guarded by content invariants (`new/duplicate/ignored/selected`) and invalid transitions are rejected.
- Dedup: deterministic decision model over URL/title/SimHash/embedding, with optional AI tie-break only for ambiguous pairs.
- Ranking: preserves existing entity/topic priority while boosting 2026 trend/jargon signals.
- Priority order baseline:
  `Tesla > Hypercars > NVIDIA > Openpilot > BYD > AV > Vehicle Software > BMS > Battery > SDV > EV > Other`.
- One daily post in `en` or `tr` with citations.
- Newsletter lifecycle in MongoDB:
  document-level `draft -> authorized -> posted`, plus `manual_posted` and `deleted`,
  with per-language variant `post_status` flow `draft -> preauth -> authorized -> posted`.
- Per-news X publishing: each approved collection item is rewritten by a guarded multimodal agent, published at most once, and persisted in `posted_news`.
- Dashboard tabs: overview, sources, news, local LLM, LLM Editor (reactive long-text chunking), observability, newsletter, config/secrets, logs.
- Passkey-first dashboard operator access with WebAuthn user verification and
  revocable short-lived administration sessions; no password form is rendered.
- Read-only local MCP adapter for Codex business-news, daily-brief, and ingestion-report queries, with guarded logging and monotonic progress notifications.
- Separate Editorial HITL MCP adapter for client-controlled, 900-token Sampling
  passes, guarded stage/progress notifications, elicited editorial review, and a second hash-bound confirmation before X publication.

## EPDK station read facade

The Node application exposes normalized, read-only station routes at
`http://localhost:8000/epdk` and `http://localhost:8000/api/epdk`. These routes
use the guarded outbound adapter for the official Şarj@TR API; they are not a
transparent `/sarjet/api` reverse proxy. The repository does not create an HTTPS
listener at `https://localhost:9443`.

Production calls carry no EPDK API token and no TLS client certificate. The
supplied APK contains no reusable TLS client credential; package-signing metadata
cannot be used for mTLS. If EPDK returns `403 Forbidden`, the request reached its
HTTP edge after TLS negotiation and was denied by upstream access policy. The
Postman collection calls production directly rather than routing through the Node
facade. See the [EPDK security analysis](../docs/EPDK_STATION_API_SECURITY_ANALYSIS.md)
and [Postman guide](../postman/README.md).

For a non-deterministic live Istanbul pricing diagnostic, run
`npm run epdk:istanbul:pricing`. It is intentionally excluded from CI and may
return `403` outside an EPDK-authorized source network; it never enables a TLS or
certificate bypass.

## Business Intelligence MCP

From the repository root, build and run the protocol entrypoint:

```bash
./scripts/ide/npm24.sh --prefix ./nodejs run build
./scripts/mcp-business-intelligence.sh
```

Codex starts this process automatically from the trusted project-scoped
`.codex/config.toml`. The MCP contract is read-only and data-minimized; scraped
and generated fields are labelled as untrusted evidence. Setup, Kubernetes
loopback forwarding, tools, examples, and guardrails are documented in
`docs/BUSINESS_INTELLIGENCE_MCP.md`.

The editorial server is started by `scripts/mcp-editorial-hitl.sh` and is
documented in `docs/EDITORIAL_HITL_MCP.md`. Its write scope is limited to
idempotent draft creation, elicited review, and one exact-text X publication
after a separate action-time form confirmation.

## Pattern-based crawler modules (non-n8n)
Inspired by tool/workflow patterns but implemented as code services:
- `src/services/retrievalTools.ts`
  - `textRetrievalTool`: fetch + readable-text extraction + block detection metadata.
  - `urlRetrievalTool`: link extraction + absolute URL resolution + dedupe/filter.
  - JS rendering gives Chromium no direct egress. A DNS-disabled browser routes
    to a loopback deny proxy, while intercepted HTTP(S) requests are fulfilled
    only through the public-only DNS-pinned Node client. Navigations and browser
    redirects are robots-authorized, the configured `USER_AGENT` is fixed, and
    request, aggregate-byte, response-byte, concurrency, and timeout budgets
    fail closed. Tune those bounds with `JS_RENDER_MAX_REQUESTS`,
    `JS_RENDER_MAX_TOTAL_BYTES`, `JS_RENDER_MAX_RESPONSE_BYTES`, and
    `JS_RENDER_MAX_CONCURRENCY`.
- `src/services/connectors/scrape.ts`
  - Uses retrieval tool pattern for resilient link discovery.
  - Selector fallback: if strict selectors return no links, retries with `article/main/a` selectors.
  - RSS fallback for scrape sources: discovers same-page feed links when HTML extraction is empty and can try bounded, operator-configured `rssFallbackUrls` when the list endpoint is blocked. Configured feeds remain subject to robots, SSRF, redirect, timeout, and response-size controls.
- `src/services/enrichment.ts`
  - Persists retrieval status (blocked/reason/resolved URL) inside extracted facts.
- `src/services/scraperAdvisor.ts`
  - Uses the central LLM gateway only after repeated scrape failures.
  - Produces a tool-free, non-executable recommendation from bounded deterministic diagnostics.
  - Never receives HTML, fetch/browser tools, source mutation, secrets, publishing, or broker access.

### Agentive scraper diagnostics

Enable the advisor only with a configured LLM provider:

- `SCRAPER_ADVISOR_ENABLED=false|true`
- `SCRAPER_ADVISOR_MIN_FAILURES=2`
- `SCRAPER_ADVISOR_MAX_PER_RUN=2`
- `SCRAPER_ADVISOR_TIMEOUT_SECONDS=60`

Completed or failed advisory evidence is included in the ingestion source
summary and pipeline logs as `scrapeAdvisory`. Recommendations cannot modify
source configuration. An operator must review the evidence, edit the source,
run Test Scrape, and save it through the existing authenticated boundary.

### Run trace and governed improvement proposals

The dashboard Run Trace Explorer joins stage logs, source evidence, scraper
advisories, correlation IDs, sampled OpenTelemetry IDs, and safe AI harness
metadata without returning prompt/response previews.

- `SCRAPER_IMPROVEMENT_PROPOSALS_ENABLED=false|true`
- `SCRAPER_IMPROVEMENT_TIMEOUT_SECONDS=60`

When enabled, an operator can ask Qwen for one non-executable improvement plan
from persisted advisory evidence. Qwen remains `toolMode=none`; the plan is
limited to allowlisted target areas and cannot contain an executable patch.
Before persistence, application policy `2026-08-09.3` rejects executable/CLI
instructions and incompatible targets, enforces minimum risk, and injects
fixture/TDD, SSRF/robots, architecture/DDD, observability, isolated-canary, and
separate-approval checks. The policy snapshot is shown in the dashboard;
Qwen cannot self-assert compliance or gain tools from skillset labels. Human
decisions require a reason. Approval produces `approved_for_sandbox`, sets the
implementation lifecycle to `queued`, and atomically writes
`scraper.improvement.implementation.requested.v1` to the MongoDB transactional
outbox. Kafka downtime does not fail the decision transaction. The current
proposal does not contain an applicable patch, so this dispatch does not itself
edit files, run commands, deploy, or hot-replace code. The Operations dashboard shows a horizontal seven-stage
workflow, operator workload counters, governance evidence, and the complete
testing specification plus implementation request state. The implementation
dispatcher is available; patch, sandbox, and deployment executors are explicitly
marked unavailable. Base deployments keep the feature disabled.

Qwen is proposal-only in this workflow. A human approve/reject decision never
invokes the model again. The API exposes
`qwenReviewRequiredAfterHumanDecision=false`; deterministic policy-version,
scope, integrity, status-transition, and actor-audit checks still run without
model involvement. Human approval is proposal-scoped and does not grant Qwen
new tools or general authority.

Blocked-source continuity preserves the source definition while quarantining
the failing endpoint through deterministic backoff. Qwen may propose a fixed,
operator-approved VPN or static proxy only as a non-executable, high-risk
network-path review. Written authorization, fixed auditable egress,
publisher-terms review, unchanged access semantics, and separate
network-security approval are mandatory. Residential proxies, proxy/IP
rotation, CAPTCHA bypass, identity spoofing, and access-control evasion remain
rejected. Only explicitly configured official or contractually approved
content alternatives are eligible for human-reviewed fallback.

## Quick start (no Docker)

```bash
cd $REPO_ROOT/nodejs
cp .env.example .env
npm install
npm run mongo:indexes
npm run seed
npm run dev
```

Open:
- API health: [http://localhost:8000/health](http://localhost:8000/health)
- Dashboard: [http://localhost:8000/dashboard/](http://localhost:8000/dashboard/)

### Local passkey bootstrap

The base deployment disables first-passkey bootstrap. The `local-sentinel`
overlay enables it for exact loopback origins only. Open the dashboard at
`http://localhost:8000/dashboard/`, select **Create first passkey**, complete
Touch ID/Windows Hello/FIDO2 verification, then select **Use passkey**. Later
passkeys can be added only while an operator session is active. The enrollment
challenge is tied to that session and cannot be completed after logout,
revocation, expiry, or by a replacement session.

Do not persist passkeys, private keys, session tokens, or fallback credentials
in local files. The server stores only public credential metadata in MongoDB;
the browser session token remains only in JavaScript memory and is cleared on
lock or page reload.
The operator token uses a three-hour absolute TTL by default. Activity does not
extend it, and lock/logout or server-side revocation ends it immediately.

For direct local starts, `npm run start` and `npm run dev:all` create a JWT
signing key in process memory when `INTERNAL_AUTH_JWT_SECRET` is absent. The
key is never written to `.env` or another file and rotates on restart, so an
existing browser session must authenticate with its passkey again. Production
does not generate a fallback key and must receive the signing key from its
managed secret boundary.

## Managed X OAuth2 publishing

The dashboard `Install > X account` step supports the official X OAuth 2.0
Authorization Code flow with PKCE for the single managed account configured via
`EXPECTED_X_USERNAME` (default `@ev_news_editorial`).

Configure the X developer application as follows:

- App type: `Web App, Automated App or Bot` (confidential client)
- App permission: `Read and write`
- Exact callback: `http://127.0.0.1:8000/oauth/x/callback`
- Requested scopes: `tweet.read users.read tweet.write offline.access`
- Client ID: copy the exact visible-ASCII value from X Developer Console. Do
  not retype, transliterate, or normalize look-alike Unicode characters.

The X callback remains on the registered loopback-IP URI. Any subsequent local
dashboard request on `127.0.0.1` is redirected with its query string to
`http://localhost:8000`, which is the canonical WebAuthn and `sessionStorage`
origin. API and OAuth callback paths are not redirected.

Workflow:

1. Authenticate in the dashboard `Administration` tab.
2. Enter the OAuth2 Client ID and Client Secret under `Install > X account`.
3. Select `Save app credentials`, then `Connect @ev_news_editorial with X` (or the configured `EXPECTED_X_USERNAME`).
4. Authorize the app on X. The callback calls `/2/users/me` and rejects any
   account other than the configured `EXPECTED_X_USERNAME` (default `@ev_news_editorial`).
5. The encrypted refresh token is used automatically near access-token expiry;
   an authenticated operator can also select `Refresh X access` without seeing
   or entering the refresh token.
6. Approve a Turkish news item through the existing HITL workflow before
   selecting its per-item X publish action.

Security and delivery behavior:

- `@xdevplatform/xdk` is isolated to `src/infrastructure/x/`.
- Client ID, Client Secret, and the encrypted access/refresh token bundle are
  stored in MongoDB `runtime_secrets`; real values must not be put in `.env`
  files. This keeps dashboard setup functional when Kubernetes runtime config
  is read-only.
- PKCE verifier values are AES-256-GCM encrypted; state is stored only as a
  SHA-256 hash in a one-time, TTL-bound MongoDB record.
- Publish preflight validates account ID, username, required scopes, and token
  expiry. Expiring tokens are refreshed before `POST /2/tweets`; X responses
  that omit an unchanged refresh token retain the prior encrypted value.
- OAuth lifecycle logs expose only stable event/error codes, scope counts,
  expected username, and expiry timestamps. Authorization URLs, codes, PKCE
  state/verifier values, client credentials, and tokens are never logged.
- `posted_news` reservation, human approval, and uncertain-delivery retry
  blocking remain authoritative. The X SDK has automatic retries disabled.
- Callback query values are omitted from logs and OAuth responses use
  `Cache-Control: no-store`.

`RUNTIME_SECRETS_MASTER_KEY` must be injected by the process/deployment secret
manager and must not be stored in a repository or local env file.

On macOS development hosts, `npm start` and `npm run dev:all` read this key from
the login Keychain item `daily-ev-news-agent.runtime-secrets-master-key`. When
the item is absent, the launcher creates it once and passes it only to the child
process environment. The value is never written to `.env`, command arguments,
application logs, or repository files. Production remains fail-closed and must
receive the key from its deployment secret manager. Do not delete or rotate the
Keychain item without re-encrypting persisted `runtime_secrets`; the existing
encrypted values depend on that key.

## Kafka + Outbox (verbose local mode)

Outbox dispatch requires a running broker. Use local operational scripts for Kafka-only mode:

```bash
cd $REPO_ROOT/nodejs
npm run eventing:kafka:up
npm run eventing:kafka:status
npm run eventing:kafka:topics
npm run eventing:init
```

Recommended `.env` for Kafka-only policy mode (no RabbitMQ dependency):
- `EVENT_OUTBOX_ENABLED=true`
- `EVENT_OUTBOX_DISPATCHER_ENABLED=true`
- `EVENT_BROKER_PROVIDER=kafka`
- `EVENT_BROKER_ROUTING_MODE=policy`
- `EVENT_BROKER_GUARDRAIL_MODE=strict`
- `EVENT_BROKER_KAFKA_TOPICS_CSV=*`

The root Docker Compose profile includes a single-node Redpanda service for
local derived delivery. A one-shot `redpanda-init` container creates every
declared topic before the application starts. MongoDB and its transactional
outbox remain authoritative; the broker volume can be discarded and rebuilt
from accepted outbox records.

Replay dead letters during initialization:

```bash
npm run eventing:init:replay
```

Stop local Kafka:

```bash
npm run eventing:kafka:down
```

Pub/sub topic inventory and DDD suitability notes:
- `docs/EVENTING_PUBSUB_CATALOG.md`

## Local ytu model for large news (3+ pages)

Start the local Turkish Gemma endpoint with larger context:

```bash
cd $REPO_ROOT/nodejs
PORT=11434 HOST=127.0.0.1 QUANT=Q8_0 CTX_SIZE=8192 REASONING_BUDGET=0 ./scripts/local_turkish_gemma_t1.sh start
```

Dashboard workflow:
- `LLM Editor` tab: paste long text, review live token/chunk stats, apply chunk to Local LLM.
- `Local LLM` tab: use provider `local` + model `ytu-ce-cosmos/Turkish-Gemma-9b-T1 (local)`.

## One-off pipeline run

```bash
npm run run:pipeline
```

Or API:

The example below is for local legacy mode with OAuth DPoP disabled. In a DPoP
deployment, keep the OAuth credential in `Authorization: DPoP ...` with its
`DPoP` proof and send the operator token separately as
`X-Internal-Authorization: Bearer ...`.

```bash
curl -X POST http://localhost:8000/pipeline/operations/prepare \
  -H "Authorization: Bearer $INTERNAL_OPERATOR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"operation":"trigger","idempotencyKey":"replace-with-unique-key","reason":"Manual ingestion request"}'
```

Present the returned `confirmationPhrase` to the human, then submit the exact
phrase with the same command fields to `POST /pipeline/operations/accept`.
Acceptance is ingestion-only and durable through the command/audit/outbox
transaction; the API does not support `forcePost` or model/output overrides.

## Dummy data + admin bootstrap (guardrail-safe)

This seeds dummy sources/articles and initializes internal admin auth secrets through encrypted runtime secret storage.

```bash
RUNTIME_SECRETS_MASTER_KEY='replace-with-secret-manager-value' \
INIT_ADMIN_PASSWORD='ChangeMe!123' \
npm run init:dummy-admin -- --articles=60 --admin-username=internal-admin
```

Guardrails:
- Script does not write secret files.
- Script does not print plaintext secret values.
- `INTERNAL_AUTH_PASSWORD_HASH` and `INTERNAL_AUTH_JWT_SECRET` are persisted via `RuntimeSecret` encryption.

## CPO catalog sanitization (guardrail-safe)

The tracked EPDK catalog CSV is publish-safe (contact/tax columns removed). Re-apply sanitization after catalog refresh:

```bash
npm run sanitize:cpo-catalog
```

## 2026 Trend Config

The MongoDB `sources.config` document supports:
- `includeKeywords: string[]`
- `excludeKeywords: string[]`
- `termPacks: string[]`
- `minSignalScore: number`

Example:

```json
{
  "url": "https://nvidianews.nvidia.com/rss",
  "includeKeywords": ["physical ai", "robotics"],
  "excludeKeywords": ["sponsored", "giveaway"],
  "termPacks": ["nvidia_vla", "nvidia_rubin", "nvidia_alpamayo"],
  "minSignalScore": 2.5
}
```

Ingestion keeps raw items and marks low-signal normalized articles as `ignored` with explicit skip reasons in metadata.

## News source workers

The built-in catalog restores the historical RSS and scrape sources. Sync is idempotent and preserves an operator's existing `enabled` choices and polling timestamps:

The catalog includes the TRM Labs Blog as a same-domain scrape source for blockchain intelligence, crypto compliance, and security analysis. Its selectors accept only dated `https://www.trmlabs.com/resources/blog/<slug>` articles; product and navigation links remain outside the ingestion boundary.

```bash
npm run sync:news-sources -- --preserve-enabled=true --disable-dummy=true
```

Worker controls:

- `INGEST_SOURCE_CONCURRENCY=4` bounds parallel source connectors.
- `NEWS_SOURCE_WORKER_ENABLED=true` enables the due-source scheduler.
- `NEWS_SOURCE_WORKER_CRON=*/15 * * * *` checks polling windows every 15 minutes.
- `NEWS_SOURCE_WORKER_LOCK_ENABLED=true` prevents duplicate cycles across replicas using MongoDB leases.
- `NEWS_SOURCE_CATALOG_SYNC_ON_STARTUP=true` installs or updates catalog configuration without overwriting existing enabled flags.

All RSS and scrape HTTP requests resolve through the public-network HTTP policy. Loopback, private, link-local and metadata endpoints are rejected before connection and on every redirect. Robots rules are cached per origin and evaluated for the configured user agent.

## Dedup Decision Config

Deterministic dedup is always on and remains the primary authority.  
Optional AI adjudication is only used when deterministic verdict is `ambiguous`.

`ENV` keys:
- `DEDUP_AI_PROVIDER=none|local|openai|ollama`
- `DEDUP_AI_MODEL=...` (optional override)
- `DEDUP_AI_ENDPOINT_URL=...` (optional override)
- `DEDUP_AI_TIMEOUT_SECONDS=15`
- `DEDUP_AI_MAX_TOKENS=260`
- `DEDUP_AI_TEMPERATURE=0`
- `DEDUP_AI_CONFIDENCE_THRESHOLD=0.72`
- `DEDUP_AI_MAX_ADJUDICATIONS_PER_RUN=4` bounds serial model calls per dedup run.

Guardrails:
- Secrets are not persisted by dedup adjudication.
- AI prompt payload is sanitized to redact token-like literals.
- If AI fails or confidence is below threshold, dedup falls back to deterministic result.
- When the adjudication budget is exhausted, unresolved candidates remain distinct rather than risking a false duplicate.

## Local Qwen 3.8

The direct local Node runtime defaults to `ollama` with
`qwen3.8:latest` for both workflow generation and dashboard Local LLM calls.
The checked-in `.env.example` carries the same non-secret defaults, so
`npm run dev` and `npm run start` do not require process-only overrides.
Compose reliability profiles may explicitly replace these values with the
deterministic `llm-mock` service.

LM Studio is supported through its OpenAI-compatible API. Configure the ignored
`nodejs/.env` file with `LLM_PROVIDER=local`, a base such as
`LOCAL_LLM_BASE_URL=http://<lm-studio-host>:1234/v1`, and the model identifier
reported by `GET /v1/models`. The gateway appends `/chat/completions` when the
configured base ends in `/v1`. It uses inference endpoints only; LM Studio model
load/download administration is intentionally outside the application runtime.
Model output remains untrusted and passes the same prompt, response, schema, and
human-approval boundaries regardless of the selected model.

Hosted-provider credentials are origin-bound in the gateway. OpenAI and
Anthropic SDK calls use only their official API origins; xAI uses the configured
`XAI_BASE_URL` only when it remains on the official `api.x.ai` HTTPS origin.
Caller-selected hosted endpoints are rejected before a provider key is read or
an SDK client is constructed. OpenAI-compatible self-hosted runtimes must use
the separately governed `local` provider path instead.

For the Docker Desktop Kubernetes `local-sentinel` profile, host Ollama
`qwen3.8:latest` is the shared provider for advisory analysis, ambiguous-only
dedup, Turkish localization, and daily-post drafting. The overlay enables:

- `LLM_PROVIDER=ollama`
- `OLLAMA_BASE_URL=http://host.docker.internal:11434`
- `OLLAMA_MODEL=qwen3.8:latest`
- `NEWS_ANALYSIS_AI_ENABLED=true`
- `DEDUP_AI_PROVIDER=ollama`

Structured Qwen calls use `think:false` and provider JSON Schema constraints to
keep the final JSON channel bounded and parseable. Turkish newsletter and X
drafting apply the versioned `editorial-communication-v1` prompt policy. The
first local pass develops an engineering thesis; a second evidence-editor pass
removes unsupported mechanisms and first-person claims. Newsletter formatting
may use one final bounded repair pass only when deterministic validation rejects
the second response. All calls pass through `src/services/llmGateway/`; there
are no direct provider SDK calls from content or publishing services.

Turkish article variants use strict `{title, summary}` JSON. `summary` contains
4-7 grounded bullets, a 2-3 sentence `Neden önemli?` section, and the exact
source line, with a maximum of 1,200 Unicode characters.

## New API Endpoints
- `GET /taxonomy/packs` -> list taxonomy groups and packs.
- `POST /sources/test-scrape` -> connector test + signal preview.
- `GET /articles/page` supports filters:
  - `trendPack=...` (single or comma-separated)
  - `is2026Trend=true|false`
  - `jargonMin` / `jargonMax`
- `PATCH /articles/:articleId/status` now enforces content transition invariants and returns `409` for invalid transitions.
- `POST /newsletter/documents/:documentId/news/:articleId/approval` approves or revokes one news item.
- `POST /newsletter/documents/:documentId/news/:articleId/prepare-x-post` creates the exact Turkish draft and reserves it as `pending_approval` without calling X.
- `POST /newsletter/documents/:documentId/news/:articleId/approve-and-post-to-x` publishes only that prepared draft after a hash-bound HITL decision.
- Legacy direct and bulk `post-to-x` routes return `409 hitl_draft_required`; they cannot bypass draft review.
- `GET /posted-news/page` returns the durable per-news publication ledger.

Dashboard additions:
- Sources tab: `Test Scrape + Signals`.
- News tab: filters for `trendPack`, `is2026Trend`, `jargon`.
- Logs tab: signal accepted/rejected counters.
- Newsletter source cards: managed-account preflight, exact Turkish draft preview, separate HITL publish action, and durable publication status.
- When the operator session is locked, the HITL desk offers inline passkey authentication and keeps every publish action disabled until the protected X preflight succeeds.

## Per-news X publishing

Workflow:

1. Open `Advanced > Newsletter Workspace` and confirm that the HITL X desk reports `@ev_news_editorial ready` (or the configured `EXPECTED_X_USERNAME`).
2. Click `X taslağını hazırla`. The agent creates the final Turkish text and the service stores it as `posted_news.pending_approval`; X is not called.
3. Inspect the exact text, model/mode metadata, source URL, and content fingerprint shown on the card.
4. Click `Bu metni onayla ve X'te yayınla`. This second click is the explicit human publication decision bound to the stored row and content hash.
5. The backend revalidates account identity, scopes, and token expiry before persisting approval, regardless of the UI readiness badge.
6. The service atomically activates the prepared row, posts its exact stored text without another model call, and finalizes it as `posted`, `failed`, or `uncertain`.

Guardrails:

- Premium X drafts are bounded by `X_PREMIUM_POST_MAX_CHARACTERS` (default and hard maximum `1200`).
- The source URL is optional in public text. If the model includes a URL, it must be the one approved source URL and may appear only once; the source remains mandatory in `posted_news` and the audit/review UI.
- Qwen receives bounded title, summary, full text, extracted facts, and entities. It has no browser, shell, secret, or infrastructure tools; "research" means evidence analysis and cross-checking within that approved context.
- The `editorial-communication-v1` policy requires one engineering/system thesis, rejects generic PR phrases and unsupported first-person claims, and limits decorative emoji/hashtags.
- Secret-like literals, email addresses, and phone numbers block the side effect.
- Image inputs require public HTTPS DNS resolution and reject private hosts, credentials, nonstandard ports, and signed/secret query parameters.
- `posting` and `uncertain` documents cannot be retried automatically, preventing duplicate posts after ambiguous X timeouts.
- Every prepared-draft decision records actor, managed account, action, and timestamp in the approval audit; token material is never included.
- X and LLM credentials remain runtime-only; `posted_news` stores only compact policy hashes/decisions, never raw requests or secrets.

## Turkish refine via Hugging Face (YTU)

Set provider and key before using newsletter refine:

```bash
LLM_PROVIDER=huggingface
HUGGINGFACE_API_KEY=YOUR_HF_TOKEN
HUGGINGFACE_MODEL_ID=ytu-ce-cosmos/turkish-gpt2-large-750m-instruct-v0.1
```

Then restart API/dashboard.  
`POST /newsletter/documents/:id/refine` now calls the configured provider and preserves deterministic citations (`[A1]`, `[A2]`, ...).

## Tests

```bash
npm test
```

The suite covers domain invariants, MongoDB transactions and references,
reconciliation/query plans, event idempotency, catalog/CPO services, security,
editorial harness policy, routing, and external-side-effect guardrails.

Documentation and diagram parity:

```bash
npm run docs:guardrails
plantuml -checkonly docs/diagrams/*.puml
```

Service-level TDD coverage guards (CI-enforced):

```bash
npm run test:tdd:services
```

Dashboard Selenium E2E uses the production dashboard assets with an in-memory,
deterministic fixture API. It never reads MongoDB, runtime secrets, X credentials,
or external providers:

```bash
npm run test:e2e:dashboard
```

The suite navigates all dashboard screens and exercises each scraper-management
controller family, including source preview/CRUD/toggle/priority actions, pipeline
run feedback, proposal refresh, trace inspection, and approve/reject after dynamic
re-render. Browser-native passkey ceremonies, external OAuth redirects, and live X
publishing remain separate security/UAT boundaries. Use
`npm run test:e2e:dashboard:headed` for interactive local diagnosis.

Local launchers also provide non-secret development defaults: the due-source worker
is enabled when `NEWS_SOURCE_WORKER_ENABLED` is unset, and `OLLAMA_BASE_URL` is
derived from `LOCAL_LLM_ENDPOINT` when Ollama is active. Explicit environment values
always take precedence; no value is persisted to an `.env` file.

Boundary checklist guardrail (route/repository and cross-domain repository coupling):

```bash
npm run boundary:checklist
```

Workflow UAT (API + dashboard + pipeline + newsletter surface):

```bash
npm run test:uat
```

Gitpod + ChatGPT Atlas UAT:

```bash
GITPOD_WORKSPACE_URL=https://<workspace-id>.gitpod.io \
ATLAS_API_KEY=... \
ATLAS_MODEL=gpt-4o-mini \
npm run test:uat:gitpod:atlas
```

Prompt local ChatGPT Atlas from CLI:

```bash
npm run atlas:prompt -- --prompt "Run Gitpod UAT and return only the exact shell commands."
```

Optional Atlas overrides (sent through `/local-llm/prompt`):

```bash
ATLAS_API_KEY=... \
ATLAS_MODEL=gpt-4o-mini \
ATLAS_ENDPOINT_URL=https://api.openai.com/v1/chat/completions \
npm run atlas:prompt -- --label "atlas-uat" --json --prompt "Analyze latest UAT report and propose fixes."
```

Report output: `.runtime/uat-workflows-report.json`.

## Docker

```bash
cd $REPO_ROOT/nodejs
cp .env.example .env
docker compose up --build
```

The Compose stack starts MongoDB 8 as `rs0` and launches a lightweight local LLM
mock service at `http://localhost:8081` so `/health/verbose` and local LLM dashboard
flows can run without a heavyweight model.

For real Turkish Gemma in a separate Dockerized LLM service (cluster mode), use the root script:

```bash
cd $REPO_ROOT
./scripts/cluster-up.sh
```

## Documentation

- [Observability architecture and SLOs](../docs/architecture/OBSERVABILITY_ARCHITECTURE.md)
- [Node documentation index](docs/README.md)
- [Architecture and persistence](docs/ARCHITECTURE_UML.md)
- [C4 containers/deployment](docs/C4_TIER2_APPLICATION.md)
- [Use-case diagrams](docs/USE_CASE_SEQUENCE_DIAGRAMS.md)
- [API catalogue](docs/API_CATALOGUE.md)
- [Operations and deployment](docs/RUNTIME_OPERATIONS.md)
- [PlantUML sources and SVG renders](docs/diagrams/README.md)
- [Repository documentation index](../docs/README.md)
- [MongoDB migration report](../docs/architecture/MONGODB_MIGRATION_REPORT.md)
