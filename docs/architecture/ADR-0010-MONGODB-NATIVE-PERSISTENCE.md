# ADR-0010: MongoDB-native authoritative persistence

- Status: Accepted
- Date: 2026-08-05
- Scope: ingestion, content, publishing, newsletter, deduplication, CPO pricing,
  catalog, runtime administration, authentication, and eventing

## Decision

MongoDB is the only authoritative application database. The Node runtime uses
Mongoose solely inside infrastructure adapters. Domain and application layers use
ports and opaque string identities and do not depend on Mongoose, BSON, HTTP, or
deployment clients.

The data model is reference-first where a concept has its own lifecycle or is
shared by more than one aggregate. References use `ObjectId` for content entities
and stable natural string/UUID identifiers for operational ledgers whose identity
is already part of the domain contract. Cross-collection presentation views use
bounded aggregation pipelines and `$lookup`; write paths do not emulate SQL joins.

Embedding is limited to state owned by one aggregate and read or written with it,
such as article variants, related links, daily-post item ordering, catalog
inventory values, and bounded run/event audit snapshots. Shared authorities such
as sources, raw items, articles, deduplication clusters, CPO snapshots/products/
lines, comparisons, and outbox events remain separate collections with indexed
references.

Multi-document invariants use MongoDB transactions with snapshot read concern,
majority+journaled writes, primary read preference, and retryable writes. MongoDB
must therefore run as a replica set or behind a transaction-capable `mongos`
endpoint in every supported environment. Business
mutations and their outbox records commit in the same transaction. Redis,
Elasticsearch, Kafka, and RabbitMQ are rebuildable projections or delivery paths,
never authorities.

## Invariants

- A raw item references one existing source.
- An article references one source and, when ingestion produced it, one raw item.
- A deduplication cluster references a primary article and bounded member article
  identifiers; articles may point back to their cluster.
- Daily posts and newsletter items reference articles rather than copying source
  or article authority fields.
- CPO lines reference snapshots/products; review events reference snapshots;
  comparison lines and notifications reference their comparison.
- Event identifiers and `(topic, idempotencyKey)` are unique.
- Outbox claim order is indexed by status, next attempt, creation time, and event
  identifier.
- Catalog import and reclassification mutations increment aggregate versions and
  write projection/broker outbox state atomically.

MongoDB does not enforce foreign keys. `npm run mongo:reconcile` is the deterministic
sensor for orphan references, collection/index inventory, replica-set health, and
an audit hash. Any non-zero orphan count blocks release.

## Performance rules

- Design indexes from actual filters, sort order, and pagination shape.
- Use cursor/keyset-compatible sort keys; do not recreate relational offset joins
  in an adapter.
- Keep `$lookup` out of hot mutation paths and constrain it with indexed equality
  references and bounded result sets.
- Reject unbounded arrays in aggregate design reviews. Promote independently
  growing records to referenced collections.
- Run `npm run mongo:query-plans` after query/index changes. Critical plans must
  contain `IXSCAN`, no `COLLSCAN`, and bounded scan amplification.
- Run `npm run mongo:distribution-policy` in every build and
  `npm run mongo:distribution-readiness` against each deployed database.
- Do not activate sharding without sampled shard-key evidence, compatible unique
  indexes, targeted dominant queries, and a reviewed cross-shard transaction and
  rebalancing plan.
- Pool, selection, socket, idle, and transaction timeouts are explicit environment
  settings; requests fail closed when MongoDB is unavailable.

## Consequences

The application no longer contains a relational compatibility adapter, SQL-style
counter collection, local JSON authority, Prisma dependency, schema generator, or
SQLite startup step. Reads that need shared authority data may require a deliberate
aggregation view. Cross-document integrity is protected by application invariants,
transactions, unique/compound indexes, and reconciliation rather than SQL foreign
keys.

The local single-node replica set gives correct transaction semantics but no high
availability. Production requires a three-member replica set or managed MongoDB,
TLS/authentication, point-in-time or snapshot backups, monitoring, capacity
budgets, and regular restore/failover drills.

Sharding is deferred. The current workload is small and its critical queries are
index-backed. The distribution policy classifies every authoritative collection,
records candidate keys and blockers, and rejects an unreviewed sharded topology.
Application-level CPO worker partitions are scheduling units, not database shards.
