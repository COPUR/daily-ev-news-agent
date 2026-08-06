# Catalog Reliability Engine

## Ownership and Guarantees

`catalog_vendors`, `catalog_categories`, `catalog_warehouses`,
`catalog_products`, `catalog_import_jobs`, and `catalog_migration_runs` are
normalized authoritative MongoDB collections. Product-owned inventory is a
bounded embedded value; shared vendor, category, and warehouse authorities are
stored once and referenced by stable codes. A `catalog_outbox_events` document
contains independent projection and broker-delivery state and is written in the
same MongoDB transaction as each changed product. Redis and Elasticsearch are
rebuildable projections and never participate in the import or migration
transaction.

The implementation accepts at-least-once delivery. Idempotency is enforced by
`CatalogImportJob(vendorId, idempotencyKey)` and the product identity constraint
`CatalogProduct(vendorId, sku)`. Reusing an idempotency key with a different
source hash fails with `409 catalog_idempotency_conflict`.

## Write Paths

### Import

1. Validate an import and calculate a stable SHA-256 source hash when one is
   not supplied.
2. In one transaction, claim the import job, upsert category/warehouse/product
   documents, replace bounded product inventory, increment the product version
   for a material change, and append `catalog.product.changed` outbox documents.
3. Mark the import successful in that same transaction.
4. A projection dispatcher claims only committed outbox documents. It evicts the
   Redis product cache key and indexes the current product view in Elasticsearch.
5. A separate broker dispatcher claims the matching broker-delivery states and
   publishes a canonical envelope only after commit. Projection retries and
   broker retries are deliberately independent, so an unavailable search cluster
   cannot delay the durable change stream.

The dispatcher is retry-safe: Redis deletion is idempotent and Elasticsearch
uses the product version with `external_gte`, so an older delivery cannot
overwrite a newer projection.

Catalog change events use the existing routing policy. In `policy` mode,
`catalog.product.changed` is a replayable Kafka stream. An explicit
`EVENT_BROKER_RABBITMQ_TOPICS_CSV=catalog.product.changed` override can route it
to a RabbitMQ durable topic exchange when a downstream work-queue topology is
the required integration. Kafka publishing enables idempotent production and
waits for all in-sync replica acknowledgements. RabbitMQ publishes persistent
messages through a confirm channel and waits for publisher confirms. Both paths
can retry after an uncertain acknowledgement, so consumers must deduplicate on
the stable `eventId`/`idempotencyKey` pair carried in every envelope.

Catalog endpoints require the existing internal authorization boundary by
default. Migration `actorId` is derived from the verified token subject, rather
than trusting a request-body value. A controlled local-only override requires an
explicit `x-catalog-actor-id` header, keeping every structural change
attributable.

### Administrative Migration

A category reclassification accepts at most 1,000 product IDs per transaction.
Each batch writes one `CatalogMigrationRun` with a bounded change-ledger entry
per product before changing the category. An
optimistic `version` condition prevents a migration or rollback from overwriting
a product modified by another actor. Rollback restores only documents still at the
recorded post-migration version.

Strict Mongoose schemas and application invariants reject negative price or
inventory. Compare-and-update conditions reject category changes that do not
advance the product version. For a million-product change, orchestrate bounded,
idempotent MongoDB transactions under one migration plan; do not hold one
transaction long enough to pressure the WiredTiger cache or replication window.

## Local Configuration

The dispatcher is disabled by default. Configure it only when at least one
projection is reachable; production typically enables both:

```text
CATALOG_PROJECTION_DISPATCHER_ENABLED=true
CATALOG_PROJECTION_BATCH_SIZE=25
CATALOG_PROJECTION_POLL_INTERVAL_MS=2000
CATALOG_PROJECTION_CLAIM_TTL_MS=60000
CATALOG_BROKER_DISPATCHER_ENABLED=true
CATALOG_BROKER_MAX_ATTEMPTS=8
CATALOG_BROKER_BATCH_SIZE=25
CATALOG_BROKER_POLL_INTERVAL_MS=2000
CATALOG_BROKER_CLAIM_TTL_MS=60000
CATALOG_REDIS_URL=rediss://catalog-cache-user:...@redis.example:6379
CATALOG_REDIS_KEY_PREFIX=catalog:v1
CATALOG_REDIS_CACHE_TTL_SECONDS=300
CATALOG_REDIS_CONNECT_TIMEOUT_MS=1000
CATALOG_ELASTICSEARCH_NODE=https://elasticsearch.example:9243
CATALOG_ELASTICSEARCH_INDEX=catalog-products-v1
CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH=true
```

Redis uses cache-aside: reads populate `catalog:v1:product:{productId}` only on
a miss. Product events delete that key after commit. A Redis failure is a cache
miss, never a failed catalog transaction. Cache misses for the same product are
coalesced in-process to avoid a thundering herd. Elasticsearch failures leave
the projection outbox event retryable; broker failures leave only the broker
delivery retryable. Each is marked `dead` after its configured attempt limit for
operator replay.

Catalog HTTP responses are `Cache-Control: no-store`; Redis is the bounded,
version-invalidated application cache, not a source of truth for intermediaries.

## Production MongoDB Profile

The bundled local profile is a single-node replica set. A high-reliability
deployment uses at least three voting members or managed MongoDB, majority
journaled writes, authentication/TLS, point-in-time or snapshot recovery,
periodic restore tests, and monitored replication lag.

Compound indexes serve exact identity and range queries:
`(vendorCode, sku)`, `(categoryCode, priceCents, id)`,
`(vendorCode, priceCents, id)`, and `(createdAt, id)`. Validate these through
MongoDB `explain("executionStats")` against representative volume.

## Scaling Boundary

MongoDB storage sharding is currently deferred by the distribution policy. If
measured production load later requires it, evaluate a stable vendor/product
routing key with `analyzeShardKey`. Product, inventory, and review records would
need co-location; vendor imports would fan out into shard-local transactions, and
the unsharded coordinator would expose a version only after all shards complete.
That design is not approved until unique identifiers, outbox routing, cross-shard
transaction cost, balancer operations, and failback are resolved in an ADR.

Eventual consistency is acceptable for Redis, Elasticsearch, aggregate counts,
and public latest-arrivals feeds. It is not acceptable for SKU identity, price,
inventory, import status, migration audit rows, or rollback preconditions.

## Operational Gates

- Monitor import reuse/conflicts, product mutation counts, projection and broker
  outbox pending age, failure/dead-letter counts, cache hit rate, broker publish
  confirmations, and search indexing lag.
- Test duplicate imports, rollback on an injected failure, dispatcher crash after
  one projection succeeds, Redis loss, Elasticsearch loss, replica failover,
  and restore from backup.
- Do not enable the dispatchers in production unless Redis is TLS/ACL protected,
  Elasticsearch has authenticated transport, Kafka topic replication/minimum
  ISR or RabbitMQ durable queue bindings are verified, and the MongoDB
  durability controls above are verified.
