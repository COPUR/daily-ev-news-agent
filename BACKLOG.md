# Backlog

Last updated: 2026-02-26

## Priority legend
- `P0`: required for MVP delivery
- `P1`: quality and reliability improvements
- `P2`: scale and optimization improvements

## Active backlog (security guardrails)

| ID | Priority | Area | Task | Definition of done | Status |
|---|---|---|---|---|---|
| SEC-GR-001 | P0 | Logging/Security | Harden DB query log redaction so runtime/admin secret values never appear in Prisma query params logs | `db_query` params are redacted for token/secret/password/hash/envelope patterns; automated tests cover secret formats | Completed |
| SEC-GR-002 | P1 | Migration hygiene | Add publish-ready data hygiene workflow to sanitize/remove sensitive columns from distributable data assets | Public data export script + docs exist; guardrail check passes for published dataset path | Completed |
| SEC-GR-003 | P1 | Local env controls | Add opt-in local env guardrail mode for CI/release while preserving local developer workflow | CI/release path enforces strict check; local mode can run non-blocking with explicit flag | Completed |

## Initiative: CPO price tracking (Turkey)

Goal: track AC/DC charging tariffs for EPDK-licensed CPOs from public pricing pages, persist historical snapshots, and detect price changes reliably.

## Active backlog (CPO)

| ID | Priority | Area | Task | Definition of done |
|---|---|---|---|---|
| CPO-001 | P0 | Data model | Add Prisma entities for CPO registry, pricing snapshots, pricing lines, and scrape runs | Prisma schema + migration merged; `npm run prisma:generate` and tests pass |
| CPO-002 | P0 | Catalog | Build CPO registry import pipeline from provided EPDK CSV (`/Users/alicopur/Downloads/Şarj_Agi_Isletmeci_Lisansları.xls - list.csv`) | Import script idempotent; 183 active licenses persisted with normalized brand/legal fields |
| CPO-003 | P0 | Scraper framework | Introduce CPO pricing scraper service with per-operator parser profiles and shared fetch/retry/robots checks | Scraper can run all enabled CPO profiles and emits structured extraction output + run stats |
| CPO-004 | P0 | Official pricing parsers | Implement parser pack for known official CPO tariff pages (initial priority set from verified list) | At least initial official pages parse AC/DC + fee fields into normalized output with fixture tests |
| CPO-005 | P0 | Aggregator fallback | Implement controlled fallback parsers for `sarjfiyat.com.tr`, `tumsarjlar.com`, `cheapsarj.com` when official page is unavailable | Fallback records are source-tagged (`official` vs `aggregator`) and confidence-scored |
| CPO-006 | P0 | Normalization | Normalize tariff units/decimal formats and fee semantics (`TL/kWh`, idle fee, reservation fee, membership tier) | Validation rules reject malformed prices; normalization unit tests cover TR locale formats |
| CPO-007 | P1 | Change tracking | Add snapshot diffing and change events (`new`, `updated`, `removed`, `unchanged`) | Deterministic hash-based diffing implemented; change history queryable per CPO |
| CPO-008 | P1 | API | Add `/cpo/*` endpoints for listing operators, latest tariffs, history, and run health | API contract documented; pagination/filtering and error handling covered by tests |
| CPO-009 | P1 | Dashboard | Add CPO pricing tab with filters (operator, official/aggregator, AC/DC, last change date) | Dashboard renders latest prices + last-change indicators without console/runtime errors |
| CPO-010 | P1 | Scheduler and ops | Add scheduled CPO scrape run with retry policy, source-level logging, and health signal | Daily run works locally and in docker; failures visible via logs/health endpoints |
| CPO-011 | P1 | Testing | Add unit/integration tests for parser fixtures, normalization, diffing, and end-to-end scrape run | Target coverage for new CPO modules >= 90%; deterministic fixtures included |
| CPO-012 | P2 | Quality controls | Add anomaly alerts (sudden jump/drop thresholds) and manual review queue for low-confidence extractions | Alert rules configurable and false-positive-safe for known seasonal/promotional patterns |
| CPO-013 | P2 | Expansion | Extend coverage from known web-visible set to remaining operators as pages become public | Backlog and source registry updated; newly discovered pages onboarded with tests |
| CPO-014 | P0 | Migration | Add NoSQL migration scripts and execute transfer of existing runtime data (catalog/enablement + dedup SQL snapshot) | `migrate:nosql` script runs idempotently, writes migration summary JSON, and target NoSQL stores contain migrated records |

## Active backlog (platform carry-over)

| ID | Priority | Area | Task | Definition of done |
|---|---|---|---|---|
| N-001 | P0 | Build | Resolve all TypeScript compile issues in `/nodejs/src` | `npm run build` passes |
| N-002 | P0 | Runtime | Validate full pipeline run in Node (ingestion -> daily post) | `npm run run:pipeline` succeeds and persists run/post data |
| N-003 | P0 | Dashboard | Verify all dashboard tabs against Node API endpoints | No runtime fetch errors in browser console |
| N-004 | P0 | Migration | Produce Node migration roadmap and cutover plan docs | Docs published under `/nodejs/docs` |
| N-005 | P0 | Deployment | Add Node Dockerfile and compose profile | `docker compose up --build` runs successfully in `/nodejs` |
| N-006 | P1 | Testing | Add Vitest coverage for URL normalization and dedup clustering | Tests added and passing |
| N-007 | P1 | Newsletter | Add tests for status transitions and rollback | Invalid transitions rejected; rollback verified |
| N-008 | P1 | Config | Improve runtime config/secrets validation and update behavior | Config updates reflect safely and persist in `.env` |
| N-009 | P2 | CI/CD | Harden Node CI/CD (cache, release tagging, compose smoke) | Node CI includes deterministic cache and release path checks |
| N-010 | P2 | Data | Optional migration script from Python SQLite schema to Prisma schema | One-time migration script documented and repeatable |
| N-011 | P0 | Architecture hygiene | After domain decoupling, enforce clean code principles (single responsibility, explicit boundaries, dependency inversion, dead-code removal) across extracted services | Static checks + review checklist added; no cross-domain direct data access; duplicated utility code removed; module boundaries documented |
| N-012 | P0 | Dependency governance | Remove unnecessary/irrelevant dependencies and lock allowed stack to guardrails/architecture (NoSQL persistence, Kafka/RabbitMQ messaging, approved adapters only) | Dependency inventory report exists; each dependency mapped to active module; unused packages removed; CI gate fails on forbidden or unused dependency introduction |

## Active backlog (DDD + EDA decoupling)

Reference roadmap (source of truth for IDs/statuses):
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/EDA_DDD_DECOUPLING_ROADMAP_BACKLOG.md`

| ID | Priority | Phase | Domain | Task | Status |
|---|---|---|---|---|---|
| DDD-EDA-001 | P0 | PH-0 | Platform | Define canonical event envelope (`eventId`, `aggregateId`, `version`, `occurredAt`, `correlationId`, `payload`) | In progress |
| DDD-EDA-002 | P0 | PH-0 | Platform | Introduce event outbox NoSQL collections and dispatcher worker with Kafka/RabbitMQ publish | In progress |
| DDD-EDA-003 | P0 | PH-1 | API Gateway | Replace monolithic `api.ts` with domain routers and thin controllers | In progress |
| DDD-EDA-004 | P0 | PH-2 | Ingestion | Create ingestion application layer and connector ports (`RSS`, `Scrape`, `X`, `Grok`) | In progress |
| DDD-EDA-005 | P0 | PH-2 | Ingestion | Emit `news.raw.ingested` and `ingestion.completed` events | In progress |
| DDD-EDA-006 | P0 | PH-3 | Content | Move normalization/enrichment to content service with invariant checks | In progress |

## Completed in this pass
- Progressed DDD-EDA-003 (PH-1 API decomposition):
  - Extracted newsletter endpoints from monolithic API into dedicated router:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/newsletter.ts`
  - Mounted newsletter router from:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts`
  - Extracted pipeline endpoints from monolithic API into dedicated router:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/pipeline.ts`
  - Mounted pipeline router from:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts`
  - Extracted system observability endpoints from monolithic API into dedicated router:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/system.ts`
  - Extracted posts/stats read endpoints from monolithic API into dedicated router:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/posts.ts`
  - Mounted system + posts routers from:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts`
- Completed roadmap item `DDD-EDA-010` in `docs/architecture/EDA_DDD_DECOUPLING_ROADMAP_BACKLOG.md` (PH-5 newsletter TR conversion use-case route decoupling):
  - `approve-convert-tr` route now dispatches directly to newsletter application service use-case in dedicated router, with no route-level workflow logic.
- Added Kafka-like CPO engine orchestration for tenant/scraper/aggregator stages:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/cpoPricingEngine/eventBus.ts`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/cpoPricingEngine/tenantOrchestrator.ts`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts` (`POST /pipeline/tenants/run`)
- Added TDD coverage suite and gating script for CPO engine architecture:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/vitest.cpo-engine.config.ts`
  - `npm run test:tdd:cpo-engine`
- Added/updated CPO engine tests:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/cpoEventBus.test.ts`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/cpoTenantOrchestrator.test.ts`
- Added `CpoPricingEngine` microservice modules with 3NF-inspired NoSQL persistence:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/cpoPricingEngine/types.ts`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/cpoPricingEngine/invariants.ts`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/cpoPricingEngine/repository.ts`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/cpoPricingEngine/service.ts`
- Added CPO pricing engine API router:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/cpoPricingEngine.ts`
  - mounted at `/cpo-pricing-engine` via `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts`
- Added CPO pricing engine tests:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/cpoPricingEngineRepository.test.ts`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/cpoPricingEngineService.test.ts`
- Added architecture and backlog doc:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/CPO_PRICING_ENGINE_MICROSERVICE.md`
- Added Node migration docs:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/NODE_MIGRATION_ROADMAP.md`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/NODE_MIGRATION_PLAN.md`
- Added Node runbook:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/README.md`
- Added Node containerization:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/Dockerfile`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docker-compose.yml`
- Added Node tests:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/url.test.ts`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/dedup.test.ts`
- Refactored dedup clustering for testability and fixed pipeline warning logger behavior.
- Added Node CI workflow:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/.github/workflows/ci.yml`
- Added dependency guardrail allowlist + CI enforcement:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/config/dependency-guardrails.json`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/scripts/check_dependency_guardrails.mjs`
- Added architecture boundary guardrail + CI enforcement:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/config/architecture-boundaries.json`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/scripts/check_architecture_boundaries.mjs`
- Hardened TDD coverage gates for extracted engines:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/vitest.cpo-engine.config.ts` (`branches: 85`, others `95`)
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/vitest.dedup-engine.config.ts` (`branches: 85`, others `95`)
  - Added branch-focused test cases in:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/cpoEventBus.test.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/cpoTenantOrchestrator.test.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/dedupEngineDomain.test.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/dedupEngineEventBus.test.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/dedupEngineRepository.test.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/dedupEngineService.test.ts`
- Started API monolith decomposition for DDD-EDA-003 (PH-1):
  - Added shared route helpers:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/http.ts`
  - Extended route helper boundary exports to keep new routers guardrail-compliant:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/http.ts`
  - Extracted platform-admin endpoints into dedicated router:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/platformAdmin.ts`
  - Extracted health endpoints into dedicated router:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/health.ts`
  - Extracted sources/taxonomy/x-preview endpoints into dedicated router:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/sources.ts`
  - Extracted local-llm prompt/session endpoints into dedicated router:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/localLlm.ts`
  - Mounted extracted router from:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts`
- Progressed DDD-EDA-005 (PH-2 ingestion lifecycle events), while keeping DDD-EDA-004 extraction work isolated:
  - Added ingestion lifecycle event emission in pipeline wrapper using canonical event envelope + outbox:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/pipeline.ts`
  - Added contract regression test for `news.raw.ingested` and `ingestion.completed`:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/ingestionLifecycleEvents.test.ts`
- Added DDD/Hex anti-pattern guardrails for `utils/helpers` usage:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/scripts/check_ddd_hex_guardrails.mjs`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/config/ddd-hex-guardrails.json`
  - CI + principles + make/npm guardrail wiring updated.
- Started DDD-EDA-004 (PH-2) ingestion extraction with connector ports:
  - Added ingestion application + ports + connector registry:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/ingestion/application.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/ingestion/ports.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/ingestion/connectors.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/ingestion/types.ts`
  - Rewired pipeline ingestion orchestration through ingestion application adapter:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/pipeline.ts`
  - Added ingestion application tests:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/ingestionApplication.test.ts`
- Started DDD-EDA-008 (PH-5) newsletter service extraction:
  - Added newsletter application service with repository/adapter ports:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/newsletter/ports.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/newsletter/storeAdapter.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/newsletter/prismaAdapter.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/newsletter/service.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/newsletter/index.ts`
  - Moved `/newsletter/documents/:documentId/approve-convert-tr` business workflow from route to service:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts`
  - Rewired pipeline draft persistence through newsletter application service:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/pipeline.ts`
  - Added newsletter application TDD coverage:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/newsletterApplicationService.test.ts`
- Started DDD-EDA-006 (PH-3) content extraction while skipping DDD-EDA-004/005 ownership overlap:
  - Added content application/invariants boundary for normalization, enrichment, and status transitions:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/content/application.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/content/invariants.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/content/ports.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/content/types.ts`
  - Rewired pipeline normalization/enrichment + selected status transition through content application:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/pipeline.ts`
  - Enforced status transition invariants in API patch route and dedup persistence adapter:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/dedupEngine/prismaGateway.ts`
  - Added coverage for content invariants/application and API transition behavior:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/contentInvariants.test.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/contentApplication.test.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/articleStatusTransitionApi.test.ts`
- Completed DDD-EDA-007 in the roadmap (`docs/architecture/EDA_DDD_DECOUPLING_ROADMAP_BACKLOG.md`):
  - Added content dedup request use-case that emits `dedup.run.requested` through canonical envelope + outbox:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/content/application.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/content/ports.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/content/types.ts`
  - Rewired pipeline dedup stage to call content dedup request port (decoupled from direct dedup invocation):
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/pipeline.ts`
  - Added TDD coverage for strict/non-strict outbox behavior and dedup request execution:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/contentDedupRequest.test.ts`
- Completed DDD-EDA-009 in the roadmap (`docs/architecture/EDA_DDD_DECOUPLING_ROADMAP_BACKLOG.md`):
  - Removed remaining route-level direct usage of `newsletterStore` and switched health checks to `newsletterService`:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/health.ts`
  - Added architecture guardrail rule to block direct route->`newsletterStore` imports:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/config/architecture-boundaries.json`
- Completed DDD-EDA-011 in the roadmap (`docs/architecture/EDA_DDD_DECOUPLING_ROADMAP_BACKLOG.md`):
  - Added `llmGateway` provider-strategy boundary (`local`, `huggingface`, `openai`, `xai`, `ollama`):
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/llmGateway/types.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/llmGateway/ports.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/llmGateway/service.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/llmGateway/strategies.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/llmGateway/index.ts`
  - Rewired active LLM callers to gateway boundary:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/postGeneration.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/articleVariants.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/newsletterRefine.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/localLlm.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/connectors/grok.ts`
  - Added TDD strategy dispatch tests:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/llmGatewayService.test.ts`
- Completed DDD-EDA-008 in the roadmap (`docs/architecture/EDA_DDD_DECOUPLING_ROADMAP_BACKLOG.md`) for publishing extraction:
  - Added publishing application service + domain ports + Prisma adapter:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/publishing/types.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/publishing/ports.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/publishing/service.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/publishing/prismaAdapter.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/publishing/index.ts`
  - Rewired `pipeline.ts` to call publishing boundary instead of direct ranking/post-generation workflow:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/pipeline.ts`
  - Added publishing application TDD coverage:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/publishingApplicationService.test.ts`
- Completed DDD-EDA-012 in the roadmap (`docs/architecture/EDA_DDD_DECOUPLING_ROADMAP_BACKLOG.md`) for LLM policy clauses and audit snapshots:
  - Added central LLM policy engine with prompt/response clauses + redacted audit snapshot model:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/llmGateway/policy.ts`
  - Restored/extended LLM gateway composition exports and singleton wiring:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/llmGateway/index.ts`
  - Enforced policy/audit through provider strategies (local/huggingface/openai/xai/ollama):
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/llmGateway/strategies.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/llmGateway/types.ts`
  - Enriched prompt/refine/variant/local-llm workflows with policy audit snapshots:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/postGeneration.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/newsletterRefine.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/articleVariants.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/localLlm.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/huggingface.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/localLlm.ts`
  - Added TDD coverage for policy engine and gateway integration:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/llmPolicyEngine.test.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/llmGatewayPolicyIntegration.test.ts`
- Completed DDD-EDA-014 (PH-8 low-coupling hardening pass in this backlog):
  - Added import-cycle detection to architecture boundary guardrail (with optional allowlist support):
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/scripts/check_architecture_boundaries.mjs`
  - Added explicit Platform Admin route anti-corruption boundary rules to prevent direct route coupling to auth/runtime/scheduler internals:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/config/architecture-boundaries.json`
  - Verified current Node service graph has no local import cycles and boundary checks pass in CI scripts.
- Completed DDD-EDA-020 in the roadmap (`docs/architecture/EDA_DDD_DECOUPLING_ROADMAP_BACKLOG.md`) for boundary checklist CI enforcement:
  - Added repository-coupling boundary checklist config:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/config/boundary-checklist.json`
  - Added route/repository and cross-domain repository guardrail script:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/scripts/check_boundary_checklist.mjs`
  - Wired checklist enforcement into principles verifier, CI quality job, and local commands:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/scripts/verify_principles.mjs`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/.github/workflows/ci.yml`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/package.json`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/Makefile`
- Completed DDD-EDA-021 in the roadmap (`docs/architecture/EDA_DDD_DECOUPLING_ROADMAP_BACKLOG.md`) for dependency rationalization guardrails:
  - Added dependency inventory source of truth mapped to active modules:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/config/dependency-inventory.json`
  - Extended dependency guardrail script with inventory and policy assertions:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/scripts/check_dependency_guardrails.mjs`
    - enforces allowlist/forbidden checks plus inventory coverage, required messaging deps (`amqplib`, `kafkajs`), and NoSQL forbidden families.
  - Extended dependency guardrail config with inventory/policy guard definitions:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/config/dependency-guardrails.json`
- Completed DDD-EDA-017 in the roadmap (`docs/architecture/EDA_DDD_DECOUPLING_ROADMAP_BACKLOG.md`):
  - Added aggregate service TDD gate command:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/package.json` (`test:tdd:services`)
  - Wired strict coverage gates into CI quality job:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/.github/workflows/ci.yml` (`Service TDD coverage guards`)
  - Updated coverage guard profiles to keep `>=95` line/statement/function and `>=85` branch enforcement for active extracted service guards:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/vitest.node-only.config.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/vitest.news-date-policy.config.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/vitest.cpo-engine.config.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/vitest.dedup-engine.config.ts`
- Completed DDD-EDA-015 in the roadmap (`docs/architecture/EDA_DDD_DECOUPLING_ROADMAP_BACKLOG.md`) for idempotency and duplicate-event safety:
  - Added `idempotencyKey` to canonical event envelope and propagation path:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/eventing/envelope.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/eventing/outbox.ts`
  - Enforced outbox dedupe by `topic + idempotencyKey` (in addition to `eventId`) and propagated idempotency metadata into broker payload/headers:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/eventing/outbox.ts`
  - Added idempotent consumer behavior for CPO and Dedup in-memory buses (`publishEnvelope` replay-safe path + duplicate skip on repeated idempotency key):
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/cpoPricingEngine/eventBus.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/dedupEngine/eventBus.ts`
  - Extended dedup event persistence to keep idempotency audit metadata:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/dedupEngine/types.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/dedupEngine/repository.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/services/dedupEngine/service.ts`
  - Added TDD coverage for duplicate-delivery scenarios:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/eventEnvelope.test.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/eventOutbox.test.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/cpoEventBus.test.ts`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/dedupEngineEventBus.test.ts`
- Completed DDD-EDA-018 in the roadmap (`docs/architecture/EDA_DDD_DECOUPLING_ROADMAP_BACKLOG.md`) for architecture decision records:
  - Added ADR index and accepted decisions for PH-0..PH-8:
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/README.md`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0001-ph0-event-envelope-observability.md`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0002-ph1-api-router-decomposition.md`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0003-ph2-ingestion-application-boundary.md`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0004-ph3-content-service-boundary.md`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0005-ph4-publishing-service-boundary.md`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0006-ph5-newsletter-aggregate-boundary.md`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0007-ph6-llm-gateway-abstraction.md`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0008-ph7-platform-admin-boundary.md`
    - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0009-ph8-eda-hardening-scaling-readiness.md`
