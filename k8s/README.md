# Local Kubernetes Deployment

This profile targets the `docker-desktop` context. Docker Desktop is the cluster
manager and uses kind internally as its Kubernetes provider; this repository does
not create or manage a separate kind cluster. A stopped historical Minikube
container is not part of the active deployment.

The default `local-reliability` overlay deploys:

- MongoDB 8 as a single-node `rs0` replica-set StatefulSet with an 8 Gi PVC;
- the Node API as a separate StatefulSet;
- Redis as a derived cache;
- Redpanda/Kafka and RabbitMQ as derived event delivery paths;
- a deterministic local LLM compatibility service.

MongoDB is the only authoritative application store. The single-node replica set
provides transaction semantics for local development, but is not production HA.
Production must use a three-member replica set (or a managed MongoDB service),
authentication, TLS, backups, monitoring, and restore drills.

## Deploy

From the repository root:

```bash
./scripts/k8s-local-up.sh
```

The script refuses to deploy to a context other than `docker-desktop` unless
`K8S_CONTEXT` is explicitly set. It builds the images, applies the selected
overlay, assigns content-stamped local image tags so `IfNotPresent` cannot reuse
stale builds, waits for MongoDB, initializes `rs0`, synchronizes the application
indexes, and rolls the API only after dependencies are ready.

Open the dashboard in a second terminal:

```bash
kubectl -n daily-ev-news port-forward service/daily-ev-news-agent 8000:8000
```

Then validate:

```bash
curl http://127.0.0.1:8000/health
curl 'http://127.0.0.1:8000/health/verbose?probe=false'
```

Set `K8S_OVERLAY=local-mock` for the lightweight profile without broker/cache
services. MongoDB remains present because it is authoritative.

## State and recovery

- MongoDB data is stored in the `mongodb-data-mongodb-0` PVC at `/data/db`.
- Application pods have only ephemeral `/tmp`; there are no database or runtime
  JSON volumes attached to the application.
- Startup, readiness, and liveness probes keep traffic away from unavailable
  dependencies.
- The replica-set initialization Job is idempotent.
- Restricted pod security, non-root execution, read-only application root
  filesystems, and network policies are enforced.
- Back up MongoDB with a replica-set-aware snapshot or `mongodump`; test
  `mongorestore` into an isolated database before relying on a backup.

## Remove

```bash
./scripts/k8s-local-down.sh
```

This deletes the namespace and its local PVC-backed data. Take a backup first if
the local cluster contains data that must be retained.
