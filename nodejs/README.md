# Daily EV News Agent (Node.js)

Local-first EV/SDV/Battery news agent implemented in Node.js.

## Stack
- Node.js 24.15+ LTS (24.18.0 pinned in CI and containers)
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

## Pattern-based crawler modules (non-n8n)
Inspired by tool/workflow patterns but implemented as code services:
- `src/services/retrievalTools.ts`
  - `textRetrievalTool`: fetch + readable-text extraction + block detection metadata.
  - `urlRetrievalTool`: link extraction + absolute URL resolution + dedupe/filter.
- `src/services/connectors/scrape.ts`
  - Uses retrieval tool pattern for resilient link discovery.
  - Selector fallback: if strict selectors return no links, retries with `article/main/a` selectors.
  - RSS fallback for scrape sources: discovers feed links on list pages and ingests via RSS when HTML list extraction is empty.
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
Human decisions require a reason. Approval produces
`approved_for_sandbox`, which does not edit files, run commands, deploy, or
hot-replace code. Base deployments keep the feature disabled.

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
- `EVENT_BROKER_KAFKA_TOPICS_CSV=*.requested,*.notification.*`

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

```bash
curl -X POST http://localhost:8000/pipeline/run/async \
  -H "Content-Type: application/json" \
  -d '{"outputLanguage":"tr","forcePost":false}'
```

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

Guardrails:
- Secrets are not persisted by dedup adjudication.
- AI prompt payload is sanitized to redact token-like literals.
- If AI fails or confidence is below threshold, dedup falls back to deterministic result.

## Local Qwen 3.5

For the Docker Desktop Kubernetes `local-sentinel` profile, host Ollama
`qwen3.5:latest` is the shared provider for advisory analysis, ambiguous-only
dedup, Turkish localization, and daily-post drafting. The overlay enables:

- `LLM_PROVIDER=ollama`
- `OLLAMA_BASE_URL=http://host.docker.internal:11434`
- `OLLAMA_MODEL=qwen3.5:latest`
- `NEWS_ANALYSIS_AI_ENABLED=true`
- `DEDUP_AI_PROVIDER=ollama`

Structured Qwen calls use `think:false` to keep the final JSON channel bounded
and parseable. All calls pass through `src/services/llmGateway/`; there are no
direct provider SDK calls from content or dedup services. Advisory analysis is
serialized in-process for local GPU stability, and failures are fail-open to the
deterministic workflow.

## New API Endpoints
- `GET /taxonomy/packs` -> list taxonomy groups and packs.
- `POST /sources/test-scrape` -> connector test + signal preview.
- `GET /articles/page` supports filters:
  - `trendPack=...` (single or comma-separated)
  - `is2026Trend=true|false`
  - `jargonMin` / `jargonMax`
- `PATCH /articles/:articleId/status` now enforces content transition invariants and returns `409` for invalid transitions.
- `POST /newsletter/documents/:documentId/news/:articleId/approval` approves or revokes one news item.
- `POST /newsletter/documents/:documentId/news/:articleId/post-to-x` rewrites and posts one approved item.
- `GET /posted-news/page` returns the durable per-news publication ledger.

Dashboard additions:
- Sources tab: `Test Scrape + Signals`.
- News tab: filters for `trendPack`, `is2026Trend`, `jargon`.
- Logs tab: signal accepted/rejected counters.
- Newsletter source cards: per-item approval, guarded rewrite/post, and publication status.

## Per-news X publishing

Workflow:

1. Approve a source article in the Newsletter tab.
2. Select the output language and click `Rewrite + Post to X` on that article.
3. The agent uses a validated RSS media URL with OpenAI/xAI vision when available; otherwise it records a text-only fallback.
4. The service reserves one language-independent dedupe key before calling X and finalizes the `posted_news` document as `posted`, `failed`, or `uncertain`.

Guardrails:

- The exact source URL is mandatory and the complete output must be at most 280 characters.
- Secret-like literals, email addresses, and phone numbers block the side effect.
- Image inputs require public HTTPS DNS resolution and reject private hosts, credentials, nonstandard ports, and signed/secret query parameters.
- `posting` and `uncertain` documents cannot be retried automatically, preventing duplicate posts after ambiguous X timeouts.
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
