# Backlog

Last updated: 2026-02-25

## Priority legend
- `P0`: required for MVP delivery
- `P1`: quality and reliability improvements
- `P2`: scale and optimization improvements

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

## Completed in this pass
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
