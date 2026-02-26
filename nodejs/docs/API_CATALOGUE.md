# API Catalogue

Last updated: 2026-02-26

This catalogue is the route-level inventory for the Node runtime API.

## 1) Base URL and Routing

API router is mounted twice in `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/server.ts`:

1. root mount: `app.use(apiRouter)`
2. prefixed mount: `app.use("/api", apiRouter)`

Every endpoint below is reachable via both forms:

1. `/<path>`
2. `/api/<path>`

Example:

1. `GET /health`
2. `GET /api/health`

## 2) Authentication Modes and Route Protection

| Mode | Main switches | Route protection behavior |
| --- | --- | --- |
| Legacy dashboard/internal auth | `OAUTH2_DPOP_ENABLED=false` | Routes are not DPoP-gated. Internal platform auth is still required for internal-protected endpoints (for example `/system/config` and `/system/secrets`). |
| OAuth2.1 + PKCE + DPoP | `OAUTH2_DPOP_ENABLED=true` plus issuer/audience/JWKS config | All non-bypassed routes pass through DPoP middleware in `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/security/oauthDpop.ts`. |

Default DPoP bypass paths:

1. `/health`
2. `/health/verbose`

Internal auth-protected endpoints are enforced by platform admin service authorization:

1. `/business`
2. `/auth/policy`
3. `/system/config*`
4. `/system/secrets*`

Reference:

1. `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts`
2. `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/platformAdmin.ts`
3. `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/security/oauthDpop.ts`

## 3) Endpoint Inventory

### 3.1 Health

| Method | Path | Purpose | Route module |
| --- | --- | --- | --- |
| `GET` | `/health` | Liveness health | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/health.ts` |
| `GET` | `/health/verbose` | Extended runtime/integration probes | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/health.ts` |

### 3.2 Platform Admin and Runtime Control

| Method | Path | Purpose | Route module |
| --- | --- | --- | --- |
| `POST` | `/authenticate` | Internal auth token issuance | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/platformAdmin.ts` |
| `POST` | `/logout` | Internal auth token/session revoke | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/platformAdmin.ts` |
| `GET` | `/business` | Internal-auth protected business check | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/platformAdmin.ts` |
| `GET` | `/auth/policy` | Internal auth token/session policy | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/platformAdmin.ts` |
| `GET` | `/scheduler/jobs` | Scheduler job list/status | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/platformAdmin.ts` |
| `PUT` | `/scheduler/jobs/:jobId` | Update scheduler expression/enabled flag | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/platformAdmin.ts` |
| `POST` | `/scheduler/jobs/:jobId/run` | Manual scheduler dispatch | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/platformAdmin.ts` |
| `GET` | `/system/config` | List runtime config | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/platformAdmin.ts` |
| `PUT` | `/system/config/:key` | Update runtime config key | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/platformAdmin.ts` |
| `GET` | `/system/secrets` | List runtime secret metadata (masked) | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/platformAdmin.ts` |
| `PUT` | `/system/secrets/:key` | Set runtime secret value | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/platformAdmin.ts` |
| `DELETE` | `/system/secrets/:key` | Clear runtime secret value | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/platformAdmin.ts` |

### 3.3 Sources, Taxonomy, and X Preview

| Method | Path | Purpose | Route module |
| --- | --- | --- | --- |
| `GET` | `/sources` | List sources | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/sources.ts` |
| `GET` | `/sources/page` | Paginated/sorted source list | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/sources.ts` |
| `GET` | `/sources/health` | Source ingestion and signal counters | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/sources.ts` |
| `GET` | `/taxonomy/packs` | 2026 trend/taxonomy pack list | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/sources.ts` |
| `POST` | `/sources/test-scrape` | Connector smoke + signal preview | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/sources.ts` |
| `POST` | `/sources` | Create source | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/sources.ts` |
| `PUT` | `/sources/:sourceId` | Update source | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/sources.ts` |
| `GET` | `/x/preview` | X handles preview + dedup result | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/sources.ts` |
| `POST` | `/sources/:sourceId/toggle` | Enable/disable source | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/sources.ts` |
| `DELETE` | `/sources/:sourceId` | Delete source | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/sources.ts` |

### 3.4 Articles, Variants, and Clusters

| Method | Path | Purpose | Route module |
| --- | --- | --- | --- |
| `GET` | `/articles/page` | Paginated article list with trend filters | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts` |
| `GET` | `/articles/:articleId` | Detailed article payload | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts` |
| `POST` | `/articles/:articleId/enrich` | Re-run enrichment for an article | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts` |
| `POST` | `/articles/enrich/backfill` | Bulk enrichment backfill window | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts` |
| `PATCH` | `/articles/:articleId/status` | Status transition (`new/duplicate/ignored/selected`) with invariants | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts` |
| `GET` | `/article-variants/page` | Paginated localized variant list | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts` |
| `GET` | `/article-variants/:variantId` | Variant detail + parent article/source | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts` |
| `GET` | `/clusters/:clusterId` | Cluster membership and primary article | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts` |

### 3.5 Pipeline Runs

| Method | Path | Purpose | Route module |
| --- | --- | --- | --- |
| `POST` | `/pipeline/run` | Synchronous pipeline run | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/pipeline.ts` |
| `POST` | `/pipeline/run/async` | Async pipeline trigger | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/pipeline.ts` |
| `GET` | `/pipeline/runs/page` | Paginated pipeline run history | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/pipeline.ts` |
| `GET` | `/pipeline/runs/:runId` | Pipeline run detail | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/pipeline.ts` |
| `GET` | `/pipeline/runs/:runId/output` | Pipeline output payload | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/pipeline.ts` |
| `POST` | `/pipeline/runs/:runId/recover` | Recover from previous failed run | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/pipeline.ts` |
| `GET` | `/pipeline/runs/:runId/logs/page` | Paginated run log stream | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/pipeline.ts` |

### 3.6 Observability and System Metrics

| Method | Path | Purpose | Route module |
| --- | --- | --- | --- |
| `GET` | `/system/logs/page` | Paginated logs | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/system.ts` |
| `GET` | `/system/logs/recent` | Recent logs | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/system.ts` |
| `GET` | `/system/metrics` | Metrics aggregation (articles/runs/recovery) | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/system.ts` |
| `GET` | `/system/recovery` | Recovery counters by step | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/system.ts` |

### 3.7 Daily Posts and Stats

| Method | Path | Purpose | Route module |
| --- | --- | --- | --- |
| `GET` | `/posts/latest` | Latest generated post | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/posts.ts` |
| `GET` | `/posts/:postDate` | Post by date | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/posts.ts` |
| `GET` | `/stats` | Top-level counters | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/posts.ts` |

### 3.8 Newsletter Document Lifecycle

| Method | Path | Purpose | Route module |
| --- | --- | --- | --- |
| `GET` | `/newsletter/documents/latest` | Latest newsletter document | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/newsletter.ts` |
| `GET` | `/newsletter/documents/page` | Paginated newsletter docs | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/newsletter.ts` |
| `GET` | `/newsletter/documents/:documentId` | Document detail | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/newsletter.ts` |
| `GET` | `/newsletter/documents/:documentId/versions` | Document version history | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/newsletter.ts` |
| `POST` | `/newsletter/documents/:documentId/save-draft` | Save manual draft edits | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/newsletter.ts` |
| `POST` | `/newsletter/documents/:documentId/refine` | LLM refine for target language | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/newsletter.ts` |
| `POST` | `/newsletter/documents/:documentId/approve-convert-tr` | Turkish conversion approval flow | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/newsletter.ts` |
| `POST` | `/newsletter/documents/:documentId/authorize` | Authorize variant for posting | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/newsletter.ts` |
| `POST` | `/newsletter/documents/:documentId/post-to-x` | Post authorized content to X | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/newsletter.ts` |
| `POST` | `/newsletter/documents/:documentId/manual-posted` | Mark manually posted | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/newsletter.ts` |
| `POST` | `/newsletter/documents/:documentId/delete` | Mark deleted | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/newsletter.ts` |
| `POST` | `/newsletter/documents/:documentId/rollback` | Rollback to previous version | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/newsletter.ts` |

### 3.9 Local LLM Gateway

| Method | Path | Purpose | Route module |
| --- | --- | --- | --- |
| `POST` | `/local-llm/prompt` | One-shot local LLM prompt run | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/localLlm.ts` |
| `GET` | `/local-llm/runs/page` | Prompt run history | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/localLlm.ts` |
| `GET` | `/local-llm/runs/:runId` | Prompt run detail | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/localLlm.ts` |
| `POST` | `/local-llm/sessions` | Create local LLM chat session | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/localLlm.ts` |
| `GET` | `/local-llm/sessions/page` | Session list | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/localLlm.ts` |
| `GET` | `/local-llm/sessions/:sessionId` | Session detail | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/localLlm.ts` |
| `POST` | `/local-llm/sessions/:sessionId/messages` | Session chat message round-trip | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/localLlm.ts` |

### 3.10 Dedup Engine API

All routes are mounted under `/dedup-engine`.

| Method | Path | Purpose | Route module |
| --- | --- | --- | --- |
| `GET` | `/dedup-engine/health` | Dedup engine liveness + latest run | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/dedupEngine.ts` |
| `GET` | `/dedup-engine/schema` | Dedup NoSQL schema descriptor | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/dedupEngine.ts` |
| `GET` | `/dedup-engine/runs/latest` | Latest dedup run | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/dedupEngine.ts` |
| `POST` | `/dedup-engine/runs` | Trigger dedup run | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/dedupEngine.ts` |

### 3.11 CPO Pricing Engine API

All routes are mounted under `/cpo-pricing-engine`.

| Method | Path | Purpose | Route module |
| --- | --- | --- | --- |
| `GET` | `/cpo-pricing-engine/health` | Engine liveness + stats | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `GET` | `/cpo-pricing-engine/schema` | Engine NoSQL schema descriptor | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `GET` | `/cpo-pricing-engine/scaling` | Shard/lock config | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `GET` | `/cpo-pricing-engine/cpos` | CPO list | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `GET` | `/cpo-pricing-engine/source-configs` | Source config list | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `PUT` | `/cpo-pricing-engine/source-configs/:cpoKey` | Upsert CPO source config | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `POST` | `/cpo-pricing-engine/source-configs/:cpoKey/toggle` | Enable/disable source config | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `GET` | `/cpo-pricing-engine/pipeline/sources/plan` | Compute source-driven pipeline plan | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `GET` | `/cpo-pricing-engine/cpos/:cpoKey/latest` | Latest persisted CPO review | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `GET` | `/cpo-pricing-engine/cpos/:cpoKey/history` | CPO history | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `GET` | `/cpo-pricing-engine/cpos/:cpoKey/comparison/latest` | Latest comparison for CPO | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `GET` | `/cpo-pricing-engine/notifications` | Notification list | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `POST` | `/cpo-pricing-engine/notifications/:notificationId/ack` | Acknowledge notification | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `POST` | `/cpo-pricing-engine/cpos/:cpoKey/review` | Trigger single CPO review | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `POST` | `/cpo-pricing-engine/review/batch` | Trigger batch CPO review | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `POST` | `/cpo-pricing-engine/pipeline/tenants/run` | Tenant orchestrator run | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `POST` | `/cpo-pricing-engine/pipeline/sources/run` | Source-config pipeline run | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |
| `GET` | `/cpo-pricing-engine/results/latest` | Latest results aggregation | `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` |

## 4) Contract Conventions

1. JSON error envelope uses `{"detail":"..."}` for route-level errors.
2. Paginated endpoints commonly return:
   - `items`
   - `total`
   - `limit`
   - `offset`
   - `hasMore`
3. Health endpoints return status metadata and UTC timestamps.
4. Secret APIs return masked previews only; secret plaintext is never returned.

