# DDD + Hexagonal Refactor Plan (EDA-First)

Last updated: 2026-02-26

## 1) Current app review (`app.ts` equivalent)

There is no backend `app.ts` in current Node runtime. The equivalent composition is:

- `nodejs/src/server.ts` (HTTP bootstrap/composition root)
- `nodejs/src/routes/api.ts` (monolithic route surface)

Key findings:

1. `server.ts` is a healthy composition root, but routes/services are mounted as one monolith.
2. `api.ts` is highly coupled (routes + orchestration + direct Prisma/service calls in one module).
3. Domain boundaries for `LLM`, `News`, `Newsletter`, `Dedup` exist logically but not structurally isolated.
4. EDA exists in CPO pricing (`eventBus`) but not consistently across all domains.

## 2) Target architecture

## 2.1 Domain-aligned microservices (logical first, deployable later)

1. `news-ingestion-service`
2. `dedup-engine-service`
3. `llm-orchestration-service`
4. `newsletter-service`
5. `cpo-pricing-engine-service` (already implemented)
6. `gateway-api` (BFF/routing for dashboard)

Each service follows:

- Domain layer (entities/value objects/invariants/domain services)
- Application layer (use-cases, orchestration, policies)
- Ports (interfaces)
- Adapters (Prisma/NoSQL/HTTP/scheduler)

## 2.2 EDA event topology (cross-domain)

- `news.raw.ingested`
- `news.normalized.created`
- `news.enriched.completed`
- `dedup.run.requested`
- `dedup.run.completed`
- `llm.generation.requested`
- `llm.generation.completed`
- `newsletter.draft.created`
- `newsletter.variant.refined`
- `newsletter.authorized`
- `newsletter.posted`

## 2.3 3NF-inspired NoSQL design

Per service, normalized collections with FK-style references:

- run registry
- snapshot/version tables
- line/member tables
- events/audit tables

Example (`dedup-engine`):

- `runRegistry`
- `candidateFingerprints`
- `clusters`
- `clusterMembers`
- `events`

## 3) Execution phases

## Phase 1 (Done in this change)

Recreate dedup as isolated engine module:

- `nodejs/src/services/dedupEngine/*`
- DDD-like domain logic (`domain.ts`)
- Hex ports/adapters (`ports.ts`, `prismaGateway.ts`)
- EDA bus (`eventBus.ts`)
- 3NF-inspired NoSQL (`repository.ts`)
- legacy compatibility facade (`nodejs/src/services/dedup.ts`)
- microservice route (`/dedup-engine/*`)
- TDD gate (`npm run test:tdd:dedup-engine`)

## Phase 2 (Next)

Split News pipeline into:

1. ingestion bounded context
2. normalization/enrichment bounded context
3. ranking/post generation bounded context

With explicit application use-cases and event contracts.

## Phase 3

Extract LLM orchestration:

- provider abstraction
- prompt policy domain
- request/response audit snapshots (NoSQL)
- async event-driven generation flow

## Phase 4

Extract Newsletter bounded context:

- document lifecycle aggregate
- variant aggregate
- posting aggregate
- event-sourced audit model

## 4) TDD and coverage policy

Every bounded context gets:

1. dedicated Vitest config
2. coverage gate (>=95% lines/statements/functions, >=80% branches)
3. domain tests first, then application tests, then adapter tests

## 5) Backlog

| ID | Priority | Domain | Task | Status |
|---|---|---|---|---|
| DEDUP-001 | P0 | Dedup | Build DDD+hex engine module | ✅ Done |
| DEDUP-002 | P0 | Dedup | Add EDA event journal + NoSQL 3NF collections | ✅ Done |
| DEDUP-003 | P0 | Dedup | Add TDD coverage gate >=95% | ✅ Done |
| NEWS-001 | P0 | News | Split `pipeline.ts` into domain/application/adapters | 🔄 Next |
| LLM-001 | P0 | LLM | Create LLM orchestration microservice boundary | 🔄 Next |
| NWSLTR-001 | P0 | Newsletter | Extract newsletter aggregate and service | 🔄 Next |
| GATEWAY-001 | P1 | API | Route-per-domain gateway composition | 🔄 Next |
| EDA-001 | P1 | Platform | Shared event contracts + outbox pattern | 🔄 Next |

