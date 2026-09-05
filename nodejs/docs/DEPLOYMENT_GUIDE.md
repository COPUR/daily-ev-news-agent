# Deployment Guide

The Node API requires a transaction-capable MongoDB replica set or `mongos`
endpoint. Keep `MONGODB_REQUIRE_REPLICA_SET=true`, initialize topology before the
API, synchronize declared indexes once per release, and admit traffic only after
health and reconciliation pass.

## Local profiles

| Profile | Cluster manager | MongoDB state | Start command |
| --- | --- | --- | --- |
| Docker Compose | Docker Compose | `daily-ev-news-agent_mongodb-data` at `/data/db` | `docker compose up --build` |
| Kubernetes | Docker Desktop Kubernetes, kind-backed | PVC `mongodb-data-mongodb-0` at `/data/db` | `./scripts/k8s-local-up.sh` |

![Docker Desktop Kubernetes deployment](diagrams/rendered/C4Deployment.svg)

The application pod/container has no database-file or runtime-JSON authority
mount. Its root filesystem is read-only. The base manifest keeps
`RUNTIME_CONFIG_WRITABLE=false`, and its configured path remains on the
read-only image, so configuration changes require a reviewed deployment
rollout. Controlled local overlays may explicitly opt into a bounded writable
mount and replace `RUNTIME_CONFIG_FILE`. Kubernetes deployment images use
content-stamped tags so `IfNotPresent` cannot silently reuse a stale build.

## Release admission

The checked-in Kubernetes profile is intentionally API-only and carries the
`blocked-requires-dpop-feature-parity` dashboard annotation. It is not a
complete dashboard deployment: `ui/` has OAuth/DPoP lifecycle coverage but not
operational feature parity or a production image/service/ingress. Keep
`SERVE_DASHBOARD_STATIC=false`; dashboard release remains blocked until an
immutable UI artifact, CSP, exact origin configuration, and parity UAT are
delivered together.

1. Back up MongoDB and retain checksum evidence.
2. Build the immutable application image.
3. Apply configuration and external secret references.
4. Initialize/verify the replica set and wait for a writable primary.
5. Run `mongo:reconcile` before index synchronization. If it reports legacy
   ownerless Local-LLM history, stop and assign those records once to the
   reviewed owner, then repeat reconciliation. For a continuing local-only
   operator use
   `npm run mongo:migrate:local-llm-ownership -- --local-operator --confirm-owner-assignment`.
   Before enabling OAuth multi-principal access, instead use
   `npm run mongo:migrate:local-llm-ownership -- --issuer <exact-issuer> --client-id <client> --subject <owner-subject> --confirm-owner-assignment`.
   Both forms are idempotent and write a migration audit record; back up first.
   Never assign ambiguous shared history to an arbitrary authenticated user.
   Then run `mongo:indexes`, `mongo:reconcile`, `mongo:query-plans`, and
   distribution readiness from the release image.
6. Roll the API and verify public status-only `/health` and dependency-backed
   `/ready`. Readiness coalesces concurrent requests, requires a writable MongoDB
   primary, and observes or reconnects the durable outbox broker under a
   two-second response deadline. Use a DPoP-bound `system:operations` token for
   `/health/verbose` and the public-listener `/metrics` compatibility route.
   Prometheus scrapes the separate port `9090` listener through the restricted
   metrics Service/NetworkPolicy. Add `probe=true` only for an intentional
   bounded external-provider check.
7. On failure, retain diagnostics and roll back the image. Restore data only
   through an isolated restore/reconciliation rehearsal and controlled URI
   switch—never destructively over the current authority.

Production requires at least three voting members or managed MongoDB, TLS,
authentication, least-privilege users, network isolation, backup/PITR, monitored
replication/pool/query health, and tested failover/restore. See
[Kubernetes state resilience](../../docs/architecture/KUBERNETES_STATE_RESILIENCE.md)
and [the migration report](../../docs/architecture/MONGODB_MIGRATION_REPORT.md).

The production Kubernetes template uses a dedicated ServiceAccount with token
automount disabled and a default-deny NetworkPolicy. It admits API traffic only
from a namespace explicitly labeled `security.daily-ev-news.io/ingress=true`;
the unauthenticated internal metrics port is admitted separately only from a
namespace labeled `security.daily-ev-news.io/metrics=true`. It allows cluster
DNS, exact same-namespace MongoDB/RabbitMQ workload labels, and public TCP 443
while excluding private, loopback, link-local, documentation, and reserved IPv4
ranges. Standard NetworkPolicy cannot authorize DNS names. An environment using
managed private dependencies must add a reviewed exact-CIDR overlay.

`configMapGenerator` and `secretGenerator` give both runtime inputs content-hash
names, so a changed setting or rotated credential changes the Pod template and
forces the singleton `Recreate` rollout. The checked-in secret generator contains
rejected placeholders solely so validation renders deterministically. Production
must replace that generator in a private overlay; never edit or commit a real
`secrets.env` file. Reconcile with a GitOps inventory/prune policy (or an explicit
allowlisted prune) so superseded generated objects are removed only after no Pod
references them. Revoke the previous broker/database/provider credential at its
authority and verify denied access before deleting the old Secret; name hashing
alone is neither credential revocation nor secure garbage collection.
