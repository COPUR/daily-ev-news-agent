# DDD and Hexagonal Architecture Consolidation

Last reviewed: 2026-09-01

## Outcome

The Node runtime is organized as a modular monolith, not as a collection of
prematurely distributed microservices. The target boundary is: Express routes are
HTTP adapters, application services own use cases, domain modules own invariants,
and Mongoose repositories are infrastructure adapters. Most extracted modules
follow this rule, but legacy routes still import MongoDB models directly. That
debt is explicitly tracked as `DDD-EDA-029`; it is not described as completed.
Keeping the target local retains transaction boundaries while leaving
independently scalable workers possible when measured demand justifies them.

## Context map

The classification prevents infrastructure mechanisms from acquiring business
authority. Event delivery and the LLM gateway are platform capabilities, not
business bounded contexts. Their records are operational evidence; the business
fact and integration event remain owned by the context that produced them.

| Type | Context or capability | Application responsibility | Authoritative collections |
| --- | --- | --- | --- |
| Core | Source acquisition | Connector policy and raw-record lifecycle, including governed scraper-improvement proposals | `sources`, `raw_items`, `scraper_improvement_proposals` |
| Core | Content and editorial | Normalization, enrichment, variants, reviewable status transitions | `articles` and approved editorial evidence |
| Supporting | Deduplication | Deterministic clustering and run evidence | `dedup_clusters`, `dedup_runs` |
| Core | Publishing | Ranking, daily-post lifecycle, approvals, X OAuth connection state, and external-delivery ledger | `daily_posts`, `posted_news`, `x_oauth_attempts`, `x_oauth_connections` |
| Supporting | Newsletter | Draft, version, and authorization lifecycle | `newsletter_documents` |
| Core | CPO pricing | Source policy, tariff snapshots, comparisons, and notifications | `cpo_*` collections |
| Supporting | Catalog | Imports, products, migrations, and rebuildable projections | `catalog_*` collections |
| Generic platform | Workflow operations | Pipeline process state, attributable commands, progress, and recovery | `pipeline_runs`, `pipeline_logs`, `pipeline_operation_commands`, `pipeline_operation_audit` |
| Generic platform | Identity and administration | Auth tokens, shared attempt/rate state, passkeys and one-use challenges, encrypted secrets, grants, and scheduler leases | `internal_auth_tokens`, `internal_auth_attempt_states`, `internal_auth_passkeys`, `internal_auth_passkey_challenges`, `runtime_secrets`, `runtime_leases` |
| Generic platform | Event delivery | Outbox dispatch, dead letter, replay audit, and consumer offsets | `event_outbox`, `event_dead_letters`, `event_replay_audit`, `event_dispatch_runs`, `event_consumer_offsets` |
| Generic platform | Model gateway and harness | Provider policy, redacted run evidence, and bounded sessions | `ai_harness_runs`, `local_llm_prompt_runs`, `local_llm_chat_sessions` |
| Generic platform | Data migration and reconciliation | Versioned migration execution and immutable reconciliation evidence | `data_migration_runs` |
| Generic platform | Observability | Derived metrics, traces, logs, dashboards, and correlation views only | None; telemetry derives from context-owned state and audit ledgers |

The [current domain data ownership catalogue](architecture/CURRENT_DOMAIN_DATA_OWNERSHIP.md)
expands every wildcard into all 48 registered Mongoose collections, assigns one
owner and one record role to each, and records the remaining code/guardrail drift.

## Target dependency rule

```mermaid
flowchart LR
  inbound["HTTP / scheduler / broker inbound adapters"] --> app["application commands and queries"]
  app --> domain["aggregates / value objects / domain services"]
  app --> ports["outbound ports"]
  mongo["MongoDB adapters"] --> ports
  delivery["broker / provider adapters"] --> ports
  composition["composition root"] --> inbound
  composition --> app
  composition --> mongo
  composition --> delivery
```

- Domain code owns aggregates, value objects, invariants, and domain services. It
  does not import application, Express, Mongoose, provider SDK, broker, or
  Kubernetes types.
- Application services own use-case orchestration, transaction boundaries,
  commands/queries, and outbound port interfaces. They do not expose Mongoose
  documents or transport DTOs.
- Inbound adapters authenticate where applicable, validate all untrusted input,
  translate transport DTOs into commands/queries, and map explicit errors.
- Outbound adapters implement ports for MongoDB, brokers, providers, clocks, and
  identities. MongoDB schemas and query details stay in infrastructure.
- Cross-context behavior uses a bounded application contract or versioned
  integration event. One context never imports another context's repository or
  mutates its collections.
- Provider calls route through `nodejs/src/services/llmGateway/`; the model
  gateway has no publishing, secret, migration, or infrastructure authority.
- Shared authorities use indexed opaque references; bounded aggregate-owned
  values may be embedded. There is no SQL-shaped compatibility adapter.

Current exception: `routes/api.ts`, `routes/health.ts`, `routes/localLlm.ts`,
`routes/pipeline.ts`, `routes/posts.ts`, `routes/sources.ts`, and
`routes/system.ts` still have direct Mongoose/model access. The existing boundary
check does not catch every import through `infrastructure/mongodb/models.ts`.
Until `DDD-EDA-029` closes both the code and guardrail gap, this diagram is the
enforced target, not a statement that every route already conforms.

## Aggregate and transaction rules

1. A command loads and changes only the aggregates needed for one named business
   invariant. Aggregate identity crossing a port is an opaque string.
2. An aggregate mutation and the outbox events it creates commit in one MongoDB
   transaction. If that transaction aborts, neither state nor event is visible.
3. There is no cross-context database transaction. Long workflows use explicit
   states, versioned integration events, idempotent commands, reconciliation, and
   compensating business decisions.
4. External side effects cannot share a MongoDB transaction. They require a
   durable intent, stable idempotency identity, immutable result evidence, and an
   `uncertain` outcome that is reconciled before retry.
5. A projection, cache, broker acknowledgement, model output, metric, or audit log
   cannot become business authority.
6. Every public command/event contract has one owner, a schema version,
   compatibility fixtures, and a deprecation policy.

## Event-driven integration

The canonical Node envelope (amended by [ADR-0001](architecture/adr/ADR-0001-ph0-event-envelope-observability.md)
and `PLAT-011`) carries `eventId`, `idempotencyKey`, `topic`, `key`,
`aggregateId`, `correlationId`, explicit `schemaVersion`, explicit
`aggregateVersion` (`integer >= 1 | null`), `offset`, `occurredAt`, and a
validated payload. During the `EVENT_ENVELOPE_VERSION_MODE=overlap` deprecation
window, producers retain the deprecated `version` alias matching each topic's
legacy semantics while `nodejs/src/services/eventing/contractRegistry.ts`
translates legacy v1 envelopes deterministically without confusing schema and
aggregate versions (`catalog.product.changed` maps legacy `version` to
`aggregateVersion` with `schemaVersion: 1`; ingestion, content, dedup, CPO,
operations, scraper-improvement, shorts, engagement, and self-optimisation
topics map legacy `version` to `schemaVersion` with `aggregateVersion: null`).
Switching to `EVENT_ENVELOPE_VERSION_MODE=strict` omits legacy `version` on the
wire and rejects legacy-only envelopes fail closed; new external consumers must
pass `assertExternalConsumerAdmission()` with explicit version support.

A domain event is an internal fact; the owning application
service translates selected facts into public integration events. When an event
must follow a state change, both are committed in one MongoDB transaction.
Dispatch is at least once. Stable unique keys and durable consumer inbox claims
make duplicate delivery safe only for consumers that implement and test those
claims. Full mutating-consumer inbox coverage remains `PLAT-002`; consumer offsets
are dispatch markers and do not by themselves prevent a repeated business effect.
Kafka/RabbitMQ acknowledgements alone are never described as exactly-once
business processing. Event delivery can retry, dead letter, and replay an
envelope, but it cannot reinterpret the business fact.

## Native MongoDB model

- Reference shared entities instead of duplicating mutable names, policies, or
  prices across documents.
- Embed bounded state that is always read and written with its aggregate.
- Use `$lookup` only for bounded indexed read views, never to reproduce an ORM.
- Protect identities and idempotency with unique indexes; protect concurrent
  commands with atomic conditional updates, leases, or optimistic versions.
- Keep transactions within one application invariant. Long-running workflows use
  state machines, outbox delivery, and reconciliation.
- Defer sharding until query sampling, capacity/SLO evidence, unique-index
  compatibility, routing locality, and failback are approved.

## Implemented baseline

- Domain routers were extracted from the API composition surface.
- Ingestion, content, deduplication, publishing, newsletter, LLM, platform-admin,
  catalog, and CPO modules have explicit ports on their extracted paths; known
  legacy route exceptions remain.
- Prisma/SQLite and local JSON authorities were decommissioned.
- Native Mongoose adapters, replica-set transactions, strict schemas, indexes,
  reconciliation, query-plan guards, and distribution policy are active.
- Transactional event outbox, retry/dead-letter/replay, stable idempotency, and
  broker routing are implemented.
- CI runs dependency, DDD/hex, cross-context, storage, documentation, and AI
  harness guardrails. Their current coverage is a baseline, not proof that every
  boundary is closed.

## Known active gaps

- `DDD-EDA-029`: legacy route-to-Mongoose paths and the corresponding static-check
  bypass must move behind application command/query ports.
- `PLAT-002`: every external consumer that mutates authority needs a durable inbox
  claim plus duplicate and crash-after-effect tests.
- `PLAT-001`: CI checks required diagram source/render presence but does not yet
  compile PlantUML and compare freshly rendered SVGs.
- The eventing CI job proves broker/topic topology, not an end-to-end business
  mutation, outbox dispatch, duplicate delivery, and inbox-protected effect.

## Remaining extraction and replatforming gates

No context should become a separately deployed service or move to a different
runtime/database until it has a measured scaling, availability, security, or team
ownership need. The decision ADR must cover aggregate/API/event ownership, data
ownership, transaction replacement, compatibility, idempotent migration,
observability, RPO/RTO, rollback, staffing, and full operational cost. A new
language is not itself an extraction reason.

Extraction begins with a read-only or shadow adapter, uses production-shaped
fixtures, and retains one named authority until reconciliation proves cutover.
The local single-member MongoDB profile must be replaced with a production HA
topology before horizontal Node worker scaling. The proposed Go/AWS alternative
has its own conditional [repository plan](GO_AWS_SERVERLESS_REPOSITORY_PLAN.md);
its refined target context, aggregate, contract, and authority model is in the
[serverless domain architecture](aws-serverless/DOMAIN_AND_INTEGRATION_ARCHITECTURE.md).
It does not supersede this architecture without an approved context cutover ADR.

## Verification

```bash
cd nodejs
npm run arch:guardrails
npm run boundary:checklist
npm run ddd:guardrails
npm run deps:guardrails
npm run storage:guardrails
npm run verify:fast
```

See the [DDD/EDA roadmap](architecture/EDA_DDD_DECOUPLING_ROADMAP_BACKLOG.md),
[ADR index](architecture/adr/README.md), and
[MongoDB ADR](architecture/ADR-0010-MONGODB-NATIVE-PERSISTENCE.md).
