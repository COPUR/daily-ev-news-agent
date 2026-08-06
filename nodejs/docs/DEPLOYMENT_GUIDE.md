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
mount. Kubernetes deployment images use content-stamped tags so `IfNotPresent`
cannot silently reuse a stale build.

## Release admission

1. Back up MongoDB and retain checksum evidence.
2. Build the immutable application image.
3. Apply configuration and external secret references.
4. Initialize/verify the replica set and wait for a writable primary.
5. Run `mongo:indexes`, `mongo:reconcile`, `mongo:query-plans`, and distribution
   readiness from the release image.
6. Roll the API and verify `/health`, `/health/verbose`, the dashboard, outbox,
   scheduler lease, and local LLM/broker state.
7. On failure, retain diagnostics and roll back the image. Restore data only
   through an isolated restore/reconciliation rehearsal and controlled URI
   switch—never destructively over the current authority.

Production requires at least three voting members or managed MongoDB, TLS,
authentication, least-privilege users, network isolation, backup/PITR, monitored
replication/pool/query health, and tested failover/restore. See
[Kubernetes state resilience](../../docs/architecture/KUBERNETES_STATE_RESILIENCE.md)
and [the migration report](../../docs/architecture/MONGODB_MIGRATION_REPORT.md).
