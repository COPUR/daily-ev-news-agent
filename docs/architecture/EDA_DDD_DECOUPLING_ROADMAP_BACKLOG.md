# EDA and DDD Consolidation Roadmap

Last reviewed: 2026-09-01

## Objective

Maintain cohesive bounded contexts and explicit ports inside the Node modular
monolith. Use a transactional MongoDB outbox for cross-context delivery while
keeping each business invariant inside one local application transaction. Split a
context into an independently deployed service only after measured scaling or
isolation evidence and an approved ADR.

## Target architecture and current exceptions

| Layer | Responsibility | Guardrail |
| --- | --- | --- |
| HTTP adapters | Parse, authenticate, validate, and map responses | No repository access or business loops |
| Application services | Execute use cases and transaction boundaries | Depend on domain ports, not infrastructure |
| Domain | Entities, values, invariants, policies, and port contracts | No Express, Mongoose, provider SDK, or Kubernetes dependency |
| Infrastructure | MongoDB, broker, cache/search, source, and provider adapters | No ownership of business policy |
| Composition | Wire adapters to ports and start workers | No hidden domain behavior |

Core business contexts are source acquisition, content/editorial, publishing, and
CPO pricing. Deduplication, newsletter, and catalog are supporting contexts.
Identity/administration, workflow operations, model gateway, event delivery, and
observability are generic platform capabilities rather than business bounded
contexts. MongoDB is the sole application authority. Kafka/RabbitMQ are delivery;
Redis and Elasticsearch are derived.

The [current domain data ownership catalogue](CURRENT_DOMAIN_DATA_OWNERSHIP.md)
expands the context summary into all 57 registered Mongoose collections and
separates domain authority, operational authority/evidence, and technical
delivery state.

The table is enforced in CI by `scripts/check_architecture_boundaries.mjs`
(using the machine-readable `contextMap` in
`nodejs/config/architecture-boundaries.json`) and
`scripts/check_boundary_checklist.mjs`: zero HTTP routes import `mongoose` or
`infrastructure/mongodb/*`, and cross-context persistence imports fail CI
(`DDD-EDA-029` completed). Likewise, durable inbox protection is not complete
for every mutating consumer; `PLAT-002` remains open.

## Phase status

| Phase | Outcome | Status |
| --- | --- | --- |
| PH-0 Event foundation | Canonical envelope, correlation, structured logs, MongoDB transactional outbox | Completed |
| PH-1 HTTP decomposition | Domain routers and thin-controller guardrails | Completed (`DDD-EDA-029` removed all remaining route-to-MongoDB imports and allowlist bypasses) |
| PH-2 Ingestion | Application service and RSS/scrape/X/Grok connector ports | Completed |
| PH-3 Content | Normalization/enrichment/status invariants and dedup request port | Completed |
| PH-4 Publishing | Ranking and post generation application boundary | Completed |
| PH-5 Newsletter | Aggregate/application boundary and lifecycle ports | Completed |
| PH-6 LLM gateway | Provider-neutral gateway, policy clauses, DLP, redacted audit | Completed |
| PH-7 Platform administration | Internal auth, runtime secrets/config, scheduler commands and leases | Completed |
| PH-8 EDA/reliability | Outbox, DLQ/replay, storage distribution policy, dependency and boundary gates | Partial; mutating-consumer inbox coverage and end-to-end duplicate tests remain |

## Backlog

| ID | Priority | Scope | Exit criterion | Status |
| --- | --- | --- | --- | --- |
| DDD-EDA-001 | P0 | Canonical event envelope | All emitters carry stable event/correlation/version metadata | Completed |
| DDD-EDA-002 | P0 | Transactional outbox | Business mutation and event commit atomically in MongoDB | Completed |
| DDD-EDA-003 | P0 | Router decomposition | Extracted routes validate/dispatch through application ports | Completed (legacy routes closed under DDD-EDA-029) |
| DDD-EDA-004 | P0 | Ingestion ports | Connectors implement application-owned contracts | Completed |
| DDD-EDA-005 | P0 | Ingestion events | Versioned raw-ingested and ingestion-completed events | Completed |
| DDD-EDA-006 | P0 | Content invariants | Article transformations and transitions owned by content service | Completed |
| DDD-EDA-007 | P1 | Dedup request boundary | Pipeline invokes dedup through a port/event contract | Completed |
| DDD-EDA-008 | P0 | Publishing boundary | Ranking/post generation behind application ports | Completed |
| DDD-EDA-009 | P0 | Newsletter boundary | Routes use newsletter application service only | Completed |
| DDD-EDA-010 | P1 | Conversion use case | Language conversion removed from route logic | Completed |
| DDD-EDA-011 | P0 | Model gateway | All model calls route through `llmGateway` | Completed |
| DDD-EDA-012 | P1 | Model policy/audit | Prompt/output clauses and redacted evidence enforced | Completed |
| DDD-EDA-013 | P1 | Internal auth | Token/session policy behind reusable application boundary | Completed |
| DDD-EDA-014 | P1 | Scheduler commands | Scheduler dispatches attributable commands with lease safety | Completed |
| DDD-EDA-015 | P0 | Duplicate delivery | Covered consumers use stable idempotency identities | Partial; full durable inbox coverage is PLAT-002 |
| DDD-EDA-016 | P1 | DLQ and replay | Durable dead letters and audited replay tooling | Completed |
| DDD-EDA-017 | P0 | Service tests | Focused TDD/coverage gates run in CI | Completed |
| DDD-EDA-018 | P1 | ADRs | Accepted decisions indexed and linked | Completed |
| DDD-EDA-019 | P0 | MongoDB cutover | Reconciled authority; Prisma/SQLite/JSON runtimes removed | Completed |
| DDD-EDA-020 | P0 | Coupling fitness | Configured cycles and cross-context repository imports fail CI | Completed; cycle, cross-context persistence, machine-readable context map, and zero-bypass route rules enforced in CI |
| DDD-EDA-021 | P0 | Dependency governance | Allowlist/inventory/storage and messaging policy enforced | Completed |
| DDD-EDA-022 | P1 | Readiness | Secret/outbox/topology misconfiguration is deterministic | Completed |
| DDD-EDA-023 | P1 | Blocked-source continuity | Repeated access failures preserve source intent, allow governed fixed-egress review, use tested approved-channel fallback, and prohibit access-control circumvention | Completed |
| DDD-EDA-024 | P1 | Signal calibration | Measured false negatives improve without reducing precision | Planned |
| DDD-EDA-025 | P0 | Production MongoDB HA | Restore, primary failover, lag, pool, and multi-worker lease drills pass | Planned |
| DDD-EDA-026 | P1 | Retention/capacity | Audit/history retention and archival policies meet capacity SLOs | Planned |
| DDD-EDA-027 | P0 | HITL implementation dispatch | Human approval and a versioned, data-minimized implementation command commit atomically; Qwen is not called after HITL | Completed |
| DDD-EDA-028 | P0 | Restricted patch executor | Approved proposal resolves to an immutable patch artifact, runs in an isolated worktree with no secrets/production access, records test evidence, and never deploys without a separate approval | Planned |
| DDD-EDA-029 | P1 | Route/application boundary | All legacy routes call application command/query ports; direct Mongoose/model imports are denied by the machine-readable context map | Completed; all HTTP routes invoke application ports, route allowlist and ESM checklist bypasses closed, and 57-collection machine-readable contextMap enforced in CI |

## Distribution boundary

Application worker partitions are not MongoDB shards. Storage sharding remains
deferred until a production SLO or capacity gate is breached after retention,
query/index tuning, and vertical scaling. Approval requires sampled shard-key
quality, targeted dominant queries, compatible global uniqueness, bounded
cross-shard transactions, balancer/failback procedures, and restore evidence.

## Delivery governance

1. Add domain and application tests before adapter tests.
2. Prove rollback, duplicate delivery, crash-after-claim, broker outage, cache
   loss, replica failover, and restore behavior for affected boundaries.
3. Update the ADR, diagram source/render, API catalogue, and operational runbook.
4. Run `npm run verify:fast`, the full suite, MongoDB reconciliation/query plans,
   documentation integrity, and the relevant deployment smoke test.

See [ADR-0010](ADR-0010-MONGODB-NATIVE-PERSISTENCE.md) and the
[migration report](MONGODB_MIGRATION_REPORT.md).
