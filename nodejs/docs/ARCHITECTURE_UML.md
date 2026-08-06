# MongoDB-native Architecture

The runtime follows DDD and hexagonal boundaries: HTTP routes validate untrusted
input, application services own use cases, domain ports express persistence
needs, and Mongoose stays inside infrastructure adapters. MongoDB is the sole
application authority; brokers, Redis, and Elasticsearch are rebuildable paths.

![System context](diagrams/rendered/ArchitectureSystemContext.svg)

## Persistence rules

- Shared entities are stored once and linked by indexed `ObjectId` or stable
  string references.
- Aggregate-owned bounded values—article variants, daily-post ordering, catalog
  inventory, and audit snapshots—may be embedded.
- Write paths use native MongoDB filters, updates, transactions, and conditional
  claims. No adapter recreates SQL tables or joins.
- `$lookup` is limited to bounded read projections with indexed equality keys.
- Business state and its outbox event commit in the same local transaction.
- Strict schemas, unique indexes, reconciliation, and query-plan guards replace
  the constraint coverage formerly supplied by the relational store.

## Runtime topology

![C4 containers](diagrams/rendered/C4Container.svg)

The local transaction-capable topology is MongoDB 8 `rs0`. Sharding is deferred
until measured capacity or latency evidence meets the activation gates in the
distribution policy. `CPO_ENGINE_SHARD_COUNT` partitions worker ownership only;
it does not shard MongoDB storage.

See [ADR-0010](../../docs/architecture/ADR-0010-MONGODB-NATIVE-PERSISTENCE.md),
[the migration report](../../docs/architecture/MONGODB_MIGRATION_REPORT.md), and
[the diagram catalogue](diagrams/README.md).
