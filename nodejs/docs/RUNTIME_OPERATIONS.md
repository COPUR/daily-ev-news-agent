# Runtime Operations

The process connects to `MONGODB_URI` before serving traffic or starting enabled
workers. With `MONGODB_REQUIRE_REPLICA_SET=true`, standalone topology is rejected;
replica-set and `mongos` endpoints are accepted. Mongoose buffering is disabled,
so unavailable authority fails promptly instead of accumulating hidden writes.

`GET /health` is the public status-only liveness signal. When OAuth/DPoP is
enabled, `GET /health/verbose` and `GET /metrics` require a valid DPoP-bound
token with `system:operations`. Verbose health does not contact providers unless
the authorized operator explicitly supplies `probe=true`; those calls are
single-flight, briefly cached, DNS-pinned, no-proxy/no-redirect, size bounded,
and expose only sanitized aggregate results.

Immutable production deployments keep `RUNTIME_CONFIG_WRITABLE=false`, point
`RUNTIME_CONFIG_FILE` at the read-only image, and do not attach a writable mount
at that path. Configuration then changes only through a reviewed rollout.
Controlled local overlays may opt into a small writable directory explicitly.
The default remains `$PWD/.env` for local execution; never use the runtime
config file for provider credentials or other secrets.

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

`mongo:indexes` runs an idempotent repair of legacy duplicate active internal
operator tokens before synchronizing indexes. It keeps the newest token per
username (`issuedAt` descending, `_id` descending as the tie-breaker), revokes
the losers, and then creates the partial unique active-session index. Run this
from the release image before admitting traffic. An error is a release blocker;
do not bypass it by dropping the invariant or manually deleting authority rows.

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
