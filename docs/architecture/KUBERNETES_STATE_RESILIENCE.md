# Kubernetes State Resilience

The local deployment targets the `docker-desktop` Kubernetes context. Docker
Desktop manages the cluster and uses kind internally. The repository's Kustomize
profile does not create a separate kind cluster.

```mermaid
flowchart LR
    operator["Local operator"] --> service["API Service"]
    service --> app["Node API StatefulSet"]
    app -->|"authoritative transactions"| mongo["MongoDB 8 rs0 StatefulSet"]
    mongo --> pvc["mongodb-data PVC"]
    app -->|"derived cache"| redis["Redis"]
    app -->|"derived delivery"| kafka["Redpanda / Kafka"]
    app -->|"derived delivery"| rabbit["RabbitMQ"]
    app --> llm["Local LLM compatibility service"]
```

## Recovery path

1. Kubernetes replaces an unhealthy API or MongoDB pod.
2. `mongodb-0` reattaches its retained PVC at `/data/db` and rejoins `rs0`.
3. The idempotent initialization Job verifies or initializes the replica set.
4. The API reconnects, fails stale work through its recovery policies, and only
   receives traffic after readiness succeeds.
5. Outbox dispatch resumes from MongoDB; Redis/search/brokers may be rebuilt or
   retried without becoming authoritative.

This gives restart recovery and correct transaction semantics on a local
single-node cluster. It does not give database high availability. Production
requires a three-member replica set or managed MongoDB across failure domains,
TLS/authentication, least-privilege credentials, monitored replication lag,
backups, and restore/failover drills. Application replicas may be increased only
after scheduler and worker lease behavior is validated under pod and primary
failover.
