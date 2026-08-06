# DDD and Hexagonal Architecture Consolidation

Last reviewed: 2026-08-06

## Outcome

The Node runtime is organized as a modular monolith with deployable boundaries,
not as a collection of prematurely distributed microservices. Express routes are
HTTP adapters; application services own use cases; domain modules own invariants
and ports; Mongoose repositories are infrastructure adapters. This retains local
transaction boundaries while leaving independently scalable workers possible
when measured demand justifies them.

## Bounded contexts

| Context | Application responsibility | Authoritative collections |
| --- | --- | --- |
| Ingestion | Connector orchestration and raw-record lifecycle | `sources`, `raw_items`, `pipeline_runs`, `pipeline_logs` |
| Content | Normalization, enrichment, variants, and status transitions | `articles` |
| Deduplication | Deterministic clustering and run evidence | `dedup_clusters`, `dedup_runs` |
| Publishing | Ranking, daily post generation, and X delivery ledger | `daily_posts`, `posted_news` |
| Newsletter | Draft/version/authorization lifecycle | `newsletter_documents` |
| LLM gateway / editorial harness | Provider policy, redacted run evidence, bounded sessions | `ai_harness_runs`, `local_llm_prompt_runs`, `local_llm_chat_sessions` |
| Platform administration | Auth tokens, encrypted secrets, scheduler leases | `internal_auth_tokens`, `runtime_secrets`, `runtime_leases` |
| Eventing | Transactional outbox, dead letter, replay, dispatch audit, offsets | `event_outbox`, `event_dead_letters`, `event_replay_audit`, `event_dispatch_runs`, `event_consumer_offsets` |
| CPO pricing | Source policy, tariff snapshots, comparisons, notifications | `cpo_*` collections |
| Catalog | Imports, products, migrations, projections, broker delivery | `catalog_*` collections |

## Dependency rule

```mermaid
flowchart LR
  routes["HTTP routes"] --> applications["application services"]
  applications --> domain["domain types / invariants / ports"]
  adapters["MongoDB / broker / provider adapters"] --> domain
  composition["composition root"] --> applications
  composition --> adapters
```

- Domain/application code does not import Express, Mongoose, provider SDKs, or
  Kubernetes clients.
- Cross-context behavior uses an explicit application port or versioned event;
  one context never imports another context's repository.
- Provider calls route through `nodejs/src/services/llmGateway/`.
- MongoDB schemas and native query details stay in infrastructure.
- Shared authorities use indexed references; bounded aggregate-owned values may
  be embedded. There is no SQL-shaped compatibility adapter.

## Event-driven integration

The canonical envelope carries `eventId`, `idempotencyKey`, `topic`, `key`,
`aggregateId`, `correlationId`, `version`, `occurredAt`, and a validated payload.
When an event must follow a state change, both are committed in one MongoDB
transaction. Dispatch is at least once; stable unique keys and consumer claims
make duplicate delivery safe. Kafka/RabbitMQ acknowledgements alone are never
described as exactly-once business processing.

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

## Completed consolidation

- Domain routers were extracted from the API composition surface.
- Ingestion, content, deduplication, publishing, newsletter, LLM, platform-admin,
  catalog, and CPO application boundaries have explicit ports.
- Prisma/SQLite and local JSON authorities were decommissioned.
- Native Mongoose adapters, replica-set transactions, strict schemas, indexes,
  reconciliation, query-plan guards, and distribution policy are active.
- Transactional event outbox, retry/dead-letter/replay, stable idempotency, and
  broker routing are implemented.
- CI enforces dependency, DDD/hex, cross-context, storage, documentation, and AI
  harness guardrails.

## Remaining extraction gates

No context should become a separately deployed service until it has a measured
scaling or isolation need and an ADR covering API/event ownership, data
ownership, transaction replacement, idempotent migration, observability, failure
recovery, and operational cost. The local single-member MongoDB profile must be
replaced with a production HA topology before horizontal worker scaling.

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
