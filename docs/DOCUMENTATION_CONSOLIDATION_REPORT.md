# MongoDB-Native Architecture and Documentation Consolidation Report

> Point-in-time evidence: every count, inventory, image digest, and completion
> claim in this report describes the 2026-08-06 consolidation. Use
> [the documentation index](README.md), [the current backlog](../BACKLOG.md), and
> live guardrail output for current status.

- Completed: 2026-08-06
- Consolidation branch: `codex/mongodb-native-consolidation`
- Local deployment: Docker Desktop Kubernetes, `daily-ev-news` namespace
- Result: successful

## Executive result

The platform, documentation, diagrams, tests, and local deployment now describe
and exercise one persistence architecture: MongoDB 8 with Mongoose 9. Prisma,
SQLite, and local JSON authorities have been removed from active application,
test, dependency, script, and deployment paths. Domain and application services
depend on persistence ports; native Mongoose adapters remain in infrastructure.
There is no SQL-shaped compatibility adapter over MongoDB.

All current documentation was reconciled with the implemented DDD and hexagonal
boundaries. Nineteen PlantUML sources are canonical and have nineteen matching
SVG renders. Historical files under `nodejs/migration-backups/` remain immutable
recovery evidence and are deliberately excluded from active-doc maintenance.

## Database authority and data location

The deployed authority is:

| Property | Verified value |
| --- | --- |
| Kubernetes manager/context | Docker Desktop, kind-backed / `docker-desktop` |
| Namespace | `daily-ev-news` |
| MongoDB pod/service | `mongodb-0` / `mongodb` |
| Database | `daily_ev_news_agent` |
| Topology | writable MongoDB 8 replica set `rs0` |
| Persistent volume claim | `mongodb-data-mongodb-0`, bound, 8 GiB |
| Container data path | `/data/db` |
| Application pod | `daily-ev-news-agent-0`, ready |
| Application image | `daily-ev-news-agent-node:local-c0563ea61609` |
| Image digest | `sha256:c0563ea61609669968d1801d033e6bbabcea141577c6b7bfe0a6495191dd15f7` |

The post-deploy inventory contains 40 authoritative collections and 14,819
documents. The reconciliation command checked 12 reference relationships and
found zero orphans. Its reproducible SHA-256 result is:

`2b4d7f4e9a197882f0bba92c29757589fb6fa2d61ffa0a8057242049632a7ca9`

Detailed counts, backup hashes, recovery paths, and the cutover history are in
the [MongoDB migration report](architecture/MONGODB_MIGRATION_REPORT.md).

## Native NoSQL and DDD design

- Shared mutable authorities are stored once and connected with indexed
  `ObjectId` or stable business-identity references.
- Aggregate-owned, bounded data is embedded where atomic ownership and read
  locality justify it; shared entities are not duplicated into parent records.
- Repositories issue native MongoDB predicates, projections, cursor pagination,
  atomic update operators, and bounded aggregations. `$lookup` is limited to
  explicit reference read views.
- Business invariants remain in domain/application services. Mongoose models,
  sessions, and query construction remain inside infrastructure adapters.
- Cross-document invariants use bounded transactions with snapshot reads,
  majority+journaled writes, primary preference, and idempotent retry guards.
- Business mutation and outbox event are co-written in MongoDB. Kafka,
  RabbitMQ, Redis, and Elasticsearch are derived delivery or projection paths,
  never authorities.
- Boundary schemas validate untrusted HTTP, scraper, broker, dashboard, and
  model inputs. Strict schemas and unique indexes protect stored invariants.

## Index and performance evidence

All 40 Mongoose collection index sets synchronized successfully after deployment.
Ten critical query shapes passed the live plan gate with their intended compound
index, bounded key/document examination, and no `COLLSCAN`:

| Query path | Index | Result |
| --- | --- | --- |
| Article feed | `status_1_publishedAt_-1__id_-1` | 33 keys / 33 docs / 33 returned |
| Enabled sources | `enabled_1_priority_1__id_1` | 3 / 3 / 3 |
| Due outbox claim | `status_1_nextAttemptAt_1_createdAt_1_eventId_1` | 100 / 100 / 100 |
| CPO comparison history | `cpoKey_1_createdAt_-1_id_1` | 100 / 100 / 100 |
| CPO comparison lines | `comparisonId_1_id_1` | 3 / 3 / 3 |
| Pipeline raw items | `runId_1__id_1` | bounded `IXSCAN` |
| Pipeline logs | `runId_1_ts_-1` | bounded `IXSCAN` |
| Posted-news history | `status_1_createdAt_-1` | bounded `IXSCAN` |
| CPO pricing lines | `pricingSnapshotId_1_productId_1_id_1` | bounded `IXSCAN` |
| Catalog vendor browse | `vendorCode_1_priceCents_1_id_1` | bounded `IXSCAN` |

These are local plan/correctness results, not a production load benchmark.
Production capacity still requires representative concurrency, working-set,
latency, replication-lag, and failover evidence.

## Sharding decision

Sharding is deliberately deferred. All 40 collections are classified, and 17
candidate collections have documented candidate keys, routing risks, supporting
index gaps, and unique-index conflicts. Current data volume and query plans do
not justify `mongos`, config-server, balancer, scatter-gather, and cross-shard
transaction complexity.

Activation requires measured capacity or SLO pressure after retention, index
tuning, and vertical scaling; production-like query sampling and
`analyzeShardKey`; acceptable cardinality/skew; complete unique-index strategy;
and approved rebalancing, failback, residency, and failure runbooks. The CPO
worker shard count partitions work ownership and is not MongoDB storage sharding.

## Documentation and diagram consolidation

The active documentation set now has one index at [docs/README.md](README.md) and
one Node-specific index at [nodejs/docs/README.md](../nodejs/docs/README.md).
The review updated repository and runtime READMEs, architecture and security
guides, API inventory, data journeys, integration/dependency maps, deployment and
operations guides, CI/runbook/principles, CPO documents, roadmaps/backlogs, ADR
links, and migration/eventing guardrails.

Diagram consolidation produced:

- 7 architecture, C4, deployment, security, and publishing PlantUML views;
- 12 sequence sources covering workflows WF-01 through WF-23;
- 19 generated SVGs with exact source/render parity;
- removal of duplicate `.uml` sources so `.puml` is the sole editable format.

`scripts/check_docs_integrity.mjs` now enforces local-link validity, route/API
inventory parity, MongoDB terminology, absence of retired persistence guidance,
and PlantUML/SVG source-render parity. It runs in `verify:fast`, `make ci-local`,
and CI.

## Prisma and SQLite decommission proof

The decommission guard passes and blocks reintroduction of active Prisma/SQLite
dependencies, schemas, migrations, adapters, scripts, tests, database files, and
deployment mounts. Removed runtime paths include the Prisma client/config/schema,
Prisma persistence adapters/gateways, SQLite preparation logic, SQL migration
files, and SQLite fixtures. The eventing status helper was also converted from a
retired JSON store read to a native Mongoose outbox query.

Backups remain local, Git-ignored recoverable evidence only. Rollback is an
isolated MongoDB restore followed by reconciliation and a controlled URI switch;
no Prisma/SQLite rollback runtime remains.

## Verification record

| Check | Result |
| --- | --- |
| Pinned Node 24 container build | Passed |
| Full Vitest suite | 67 files passed; 258 tests passed; 1 optional live test skipped |
| Native MongoDB integration | Transaction commit/rollback, references, outbox, and indexed access passed |
| Architecture boundaries | 153 files, 597 imports, 0 violations/cycles |
| DDD/hexagonal boundaries | 121 files, 512 imports, 0 violations |
| Dependency policy | Passed; Mongoose present and SQL dependencies absent |
| AI harness tool-free boundary | Passed, 0 violations |
| Storage decommission guard | Passed |
| Documentation integrity | 59 active Markdown files, 19 PlantUML sources, 19 SVG renders |
| PlantUML syntax | 19 sources passed `-checkonly` |
| Repository hygiene / diff check | Passed |
| Live index synchronization | 40 collections passed |
| Live reconciliation | 40 collections, 12 zero-orphan checks, passed |
| Live query plans | 10/10 bounded `IXSCAN`, no `COLLSCAN` |
| Live distribution readiness | Replica set healthy; policy passed; sharding deferred |
| Kubernetes rollout | API, MongoDB, LLM, Redis, Redpanda, and RabbitMQ ready |
| Application health | HTTP 200, `status: ok` |

## Remaining production gates

The migration and local deployment are complete. Production still requires a
three-member or managed replica set across failure domains, authentication and
TLS, least-privilege database users, snapshot/PITR and restore drills, formal
RPO/RTO, capacity/load tests, and primary-loss/network-partition/disk-pressure
failure exercises. Sharding must remain disabled until the measurable policy
gates and an approved ADR are satisfied.
