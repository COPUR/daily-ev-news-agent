# EDA + DDD Decoupling Roadmap and Backlog

Last updated: 2026-03-15

## 1) Scope and objective

Objective: decouple the monolithic API and orchestration layer into domain-aligned services with high cohesion, low coupling, and event-driven integration.

Primary targets:

1. `nodejs/src/routes/api.ts`
2. `nodejs/src/services/pipeline.ts`
3. `nodejs/src/services/newsletterStore.ts`
4. `nodejs/src/services/internalAuth.ts`
5. `nodejs/src/services/scheduler.ts`

## 2) Current-state assessment

Findings from implementation review:

1. `api.ts` is monolithic and mixes many bounded contexts.
2. `pipeline.ts` is a transaction script with cross-domain orchestration and side effects.
3. `newsletterStore.ts` mixes domain logic, workflow orchestration, persistence, migration, and integration concerns.
4. Scheduler directly calls concrete services, limiting service autonomy and horizontal scale.
5. Existing CPO and Dedup modules already demonstrate good patterns to replicate (router isolation, event bus, repository boundary).

## 3) Target architecture (DDD + EDA)

Bounded contexts:

1. `Ingestion`
2. `Content` (normalization + enrichment + variants)
3. `Dedup`
4. `Publishing` (ranking + daily post)
5. `Newsletter`
6. `LLM Gateway`
7. `Platform Admin` (auth, scheduler, runtime config)
8. `CPO Pricing`

Integration model:

1. Domain events (publish/subscribe)
2. Outbox for reliable event dispatch
3. Idempotent consumers
4. At-least-once processing semantics

## 4) Phase-based extraction plan

| Phase | Scope | Owner | Risk | Exit criteria | Test strategy |
|---|---|---|---|---|---|
| PH-0 | Baseline observability and event contract definition | Platform Lead | Medium | Event schema versioning, correlation IDs, trace IDs, and structured logs defined and merged | Contract tests for event payloads; smoke test for tracing/log fields |
| PH-1 | Split `api.ts` into domain routers and thin controllers | API/Gateway Lead | Medium | Router-per-domain composition in `server.ts`; no direct business loops in controllers | Controller unit tests + route integration tests for each domain router |
| PH-2 | Extract Ingestion application service from `pipeline.ts` | Ingestion Lead | High | Ingestion use-cases behind ports; connector adapters isolated; run events emitted | Fixture-based connector tests + idempotency tests + failure-retry tests |
| PH-3 | Extract Content service (normalization/enrichment/variant generation) | Content Lead | High | Content pipeline independent from ingestion trigger and storage details | Domain tests for invariants + concurrency tests + adapter tests |
| PH-4 | Isolate Publishing service (ranking + post generation) | Publishing Lead | Medium | Daily post generation subscribes to content-ready events; no direct coupling to ingestion | Scoring determinism tests + snapshot tests for post payloads |
| PH-5 | Isolate Newsletter service from `newsletterStore.ts` | Newsletter Lead | High | Document lifecycle aggregate, variant policy, and publishing policy in dedicated service | Aggregate transition tests + persistence tests + authorization workflow tests |
| PH-6 | Extract LLM Gateway (provider abstraction and policy engine) | AI Platform Lead | Medium | Single provider-agnostic interface with policy checks and response auditing | Provider contract tests + timeout/retry tests + redaction policy tests |
| PH-7 | Platform Admin service boundary (auth/scheduler/runtime admin) | Platform Lead | Medium | Auth, scheduler, and config/secrets separated from business APIs | Security tests, token lifecycle tests, scheduler functional tests |
| PH-8 | EDA hardening and horizontal scaling | Architecture Lead | High | Outbox/inbox, consumer groups, replay strategy, dead-letter handling in place | Chaos tests + replay tests + duplicate event handling tests |

## 5) Backlog (implementation-ready)

| ID | Priority | Phase | Domain | Task | Owner | Risk | Exit criteria | Status |
|---|---|---|---|---|---|---|---|---|
| DDD-EDA-001 | P0 | PH-0 | Platform | Define canonical event envelope (`eventId`, `aggregateId`, `version`, `occurredAt`, `correlationId`, `payload`) | Platform Lead | Medium | Envelope library used by all emitters | In progress (CPO + Dedup event buses migrated) |
| DDD-EDA-002 | P0 | PH-0 | Platform | Introduce event outbox NoSQL collections and dispatcher worker with Kafka/RabbitMQ publish | Platform Lead | High | NoSQL outbox write + retry dispatch path running with broker adapter | In progress |
| DDD-EDA-003 | P0 | PH-1 | API Gateway | Replace monolithic `api.ts` with domain routers and thin controllers | API/Gateway Lead | Medium | `api.ts` reduced to composition only | In progress (platform-admin + health + sources + local-llm + newsletter + pipeline + system + posts/stats routes extracted to dedicated routers, shared route-helper boundary introduced) |
| DDD-EDA-004 | P0 | PH-2 | Ingestion | Create ingestion application layer and connector ports (`RSS`, `Scrape`, `X`, `Grok`) | Ingestion Lead | High | Ingestion runs without direct coupling to ranking/newsletter | In progress (application service + connector ports extracted; pipeline adapter wired) |
| DDD-EDA-005 | P0 | PH-2 | Ingestion | Emit `news.raw.ingested` and `ingestion.completed` events | Ingestion Lead | Medium | Events emitted with versioned contracts | In progress (pipeline wrapper emits both topics through canonical envelope + outbox; contract regression test added) |
| DDD-EDA-006 | P0 | PH-3 | Content | Move normalization/enrichment to content service with invariant checks | Content Lead | High | Content service owns article status transitions | In progress (content normalization+enrichment app extracted; status transition invariants wired in pipeline/API/dedup gateway adapter) |
| DDD-EDA-007 | P1 | PH-3 | Content | Add content dedup request event (`dedup.run.requested`) | Content Lead | Medium | Dedup trigger decoupled from direct function call | Completed (content app emits `dedup.run.requested`; pipeline uses content dedup request port; contract tests added) |
| DDD-EDA-008 | P0 | PH-4 | Publishing | Extract ranking and post generation use-cases into publishing service | Publishing Lead | Medium | `pipeline.ts` no longer calls ranking/post generation directly | Completed (publishing app service + prisma adapter added; pipeline now uses publishing service boundary) |
| DDD-EDA-009 | P0 | PH-5 | Newsletter | Split `newsletterStore.ts` into aggregate + repository + adapters | Newsletter Lead | High | Newsletter domain isolated; API uses application service only | Completed (newsletter app service boundary active; routes use `newsletterService`; architecture guardrail blocks direct route->`newsletterStore` imports) |
| DDD-EDA-010 | P1 | PH-5 | Newsletter | Move TR conversion workflow out of route handler into use-case | Newsletter Lead | Medium | Route contains only validation and command dispatch | Completed (approve-convert-tr workflow is executed via newsletter application service use-case; route reduced to command dispatch in dedicated newsletter router) |
| DDD-EDA-011 | P0 | PH-6 | LLM Gateway | Introduce provider strategy (`local`, `huggingface`, future providers) | AI Platform Lead | Medium | All LLM calls go through one gateway port | Completed (llmGateway service + provider strategies added; active LLM callers rewired to gateway; strategy dispatch tests and boundary guardrail checks added) |
| DDD-EDA-012 | P1 | PH-6 | LLM Gateway | Add prompt/response policy clauses and audit snapshots | AI Platform Lead | Medium | Redaction + policy checks enforced centrally | Completed (central policy clauses + redacted audit snapshots enforced in LLM gateway and persisted to prompt/chat run metadata) |
| DDD-EDA-013 | P1 | PH-7 | Platform Admin | Extract internal auth service boundary and token/session policies | Platform Lead | Medium | Auth API independent and reusable across domains | Completed (reusable `internalAuthBoundary` port+adapter extracted; token/session policy contract exposed and available via platform-admin `/auth/policy`; lifecycle/policy tests added) |
| DDD-EDA-014 | P1 | PH-7 | Platform Admin | Make scheduler publish commands/events instead of direct service invocation | Platform Lead | Medium | Scheduler only dispatches commands; workers execute | Completed (platform admin service boundary introduced; scheduler dispatch path emits command/event topics and execution result events; scheduler command/event tests added) |
| DDD-EDA-015 | P0 | PH-8 | Platform | Add idempotency keys and duplicate event handling for all consumers | Architecture Lead | High | Duplicate deliveries do not cause state divergence | Completed (`idempotencyKey` added to canonical envelope/outbox dispatch headers, outbox dedupes by `topic + idempotencyKey`, and CPO/Dedup consumers skip duplicate deliveries deterministically) |
| DDD-EDA-016 | P1 | PH-8 | Platform | Add dead-letter queue and replay tooling for failed events | Architecture Lead | High | Replay from DLQ with audit trail | Completed (NoSQL `deadLetterEvents` + `deadLetterReplayAudit` collections added; replay APIs + CLI tooling implemented; replay/dead-letter dispatcher regression tests added) |
| DDD-EDA-017 | P0 | PH-0..8 | QA | Enforce TDD and coverage gates (>=95% line/statement/function; >=85% branch) per service | QA Lead | Medium | CI fails when coverage or contract tests fail | Completed (`test:tdd:services` now aggregates strict coverage guards and is wired into CI; guard profiles enforced for node-only, news-date, CPO tenant orchestrator, and dedup engine domain/service) |
| DDD-EDA-018 | P1 | PH-0..8 | DevEx | Add architecture decision records (ADR) per extraction phase | Architecture Lead | Low | ADR exists for each phase accepted into main | Completed (ADR index + PH-0..PH-8 accepted ADR set added under `docs/architecture/adr`) |
| DDD-EDA-019 | P0 | PH-0 | Platform | Add SQL->NoSQL bootstrap migration scripts for CPO/Dedup cutover | Platform Lead | High | Migration scripts are idempotent, create auditable summaries, and run in CI smoke mode | Completed (migration audit summary hash + optional `--audit-file` persistence added; `migrate:nosql:smoke` double-run idempotency guard added; CI now executes migration smoke after Prisma push; regression tests cover CPO/Dedup idempotency and audit output) |
| DDD-EDA-020 | P0 | PH-8 | Platform | Execute clean-code/low-coupling hardening pass after service extraction (SRP, explicit ports, anti-corruption boundaries, remove dead code) | Architecture Lead | High | No cyclic imports across bounded contexts; no cross-domain direct repository access; boundary checklist enforced in CI | Completed (added boundary checklist config + validator, wired into `verify_principles` + CI quality job + npm/make commands, and documented local/CI execution paths) |
| DDD-EDA-021 | P0 | PH-8 | Platform | Dependency rationalization and guardrail compliance pass (NoSQL-only persistence guardrail + Kafka/RabbitMQ messaging guardrail) | Platform Lead | High | Dependency inventory + allowlist exists; unused/irrelevant deps removed; CI fails on forbidden dependency additions | Completed (added machine-readable dependency inventory, extended dependency guardrail to enforce inventory coverage and NoSQL/messaging policy guards, and kept CI/principles gating on dependency verification) |
| DDD-EDA-022 | P1 | PH-8 | Platform | Add startup readiness gates for secrets/eventing misconfiguration surfaced in runtime logs | Platform Lead | Medium | Missing `RUNTIME_SECRETS_MASTER_KEY` and non-debug outbox-disabled mode are surfaced as deterministic degraded/fail readiness checks | Planned |
| DDD-EDA-023 | P1 | PH-8 | Ingestion | Add resilient blocked-source fallback policy (feed/API fallback for frequently blocked scrape sources) | Ingestion Lead | Medium | Blocked source classes (for example recurring `403`) no longer produce sustained zero-ingestion without explicit source-disabled rationale | Planned |
| DDD-EDA-024 | P1 | PH-8 | Content | Add adaptive/source-scoped signal threshold calibration for 2026 trend packs | Content Lead | Medium | Source-specific false-negative rates are reduced and regression suite preserves topic precision | Planned |

## 6) Sequencing and dependencies

1. `DDD-EDA-001` and `DDD-EDA-002` are mandatory before domain extraction phases.
2. `DDD-EDA-003` should complete before large domain moves to reduce merge conflicts.
3. `DDD-EDA-004` to `DDD-EDA-010` can proceed in parallel by separate teams after envelope/outbox are stable.
4. `DDD-EDA-015` and `DDD-EDA-016` must finish before horizontal scaling rollout.

## 7) Delivery governance

1. Each phase uses a release readiness checklist: domain tests, contract tests, migration rollback, and observability checks.
2. Every extracted service must expose health and schema/version endpoints.
3. No cross-domain direct repository access is allowed after phase completion.
