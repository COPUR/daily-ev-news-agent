# Runtime Operations

The process connects to `MONGODB_URI` before serving traffic or starting enabled
workers. With `MONGODB_REQUIRE_REPLICA_SET=true`, standalone topology is rejected;
replica-set and `mongos` endpoints are accepted. Mongoose buffering is disabled,
so unavailable authority fails promptly instead of accumulating hidden writes.

## Release checks

```bash
npm run storage:guardrails
npm run mongo:distribution-policy
npm run mongo:indexes
npm run mongo:reconcile
npm run mongo:query-plans
npm run mongo:distribution-readiness
npm run verify:fast
```

## Signals and responses

| Signal | Interpretation | Operator response |
| --- | --- | --- |
| No writable primary / replica lag | Authority unavailable or durability at risk | Stop admission; restore quorum or fail over |
| Pool saturation / selection timeout | Connection or workload pressure | Inspect slow queries, pool, CPU, and working set before raising limits |
| `COLLSCAN` or scan amplification | Query/index regression | Reproduce with `executionStats`; fix query/index and rerun guard |
| Transaction abort/unknown commit | Conflict, timeout, or topology change | Rely on idempotency; inspect abort and retry metrics |
| Old pending outbox / dead letters | Delivery dependency failure | Restore broker, then replay with audit |
| Redis/search outage | Derived view unavailable | Fall back to MongoDB or replay projection; never promote projection to authority |
| Secret decrypt failure | Master-key/config mismatch | Fail readiness; restore correct managed key, then rotate if exposure suspected |

Back up the replica set, retain checksums and retention metadata, and rehearse
`mongorestore` into an isolated database. Monitor query latency, pool saturation,
WiredTiger pressure, disk, replication lag, transaction aborts, outbox age,
dead letters, cache hit rate, and projection lag.
