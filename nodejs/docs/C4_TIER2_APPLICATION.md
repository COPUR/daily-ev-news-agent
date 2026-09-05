# C4 Tier 2: Application Containers

![C4 system context](diagrams/rendered/C4SystemContext.svg)

![C4 application containers](diagrams/rendered/C4Container.svg)

| Container | Responsibility | Authority and failure behavior |
| --- | --- | --- |
| SPA / bundled dashboard | Operator interaction, token lifecycle, explicit approvals | No durable business authority |
| Local pipeline operations MCP | Four-tool STDIO protocol, per-call operator verification, form elicitation, minimized status | Can request only a bounded transactional command; cannot execute workers or publish |
| Node API and workers | HTTP validation, use cases, schedulers, pipelines, publication, outbox dispatch | Target is MongoDB through ports/adapters; named legacy route/model exceptions remain under `DDD-EDA-029` |
| MongoDB replica set | Aggregates, reference records, audit ledgers, secrets, leases, and outbox | Sole application authority |
| Redis | Cache-aside catalog views with bounded TTL and single-flight fill | Disposable; miss falls back to MongoDB |
| Elasticsearch | Versioned catalog/search projection | Disposable; replay rebuilds it |
| Kafka / RabbitMQ | At-least-once event transport after MongoDB commit | Delivery only; covered consumers use durable inbox claims and complete coverage remains `PLAT-002` |
| Model providers | Optional policy-guarded inference | Never approval, publication, migration, or secret authority |

## Availability boundary

MongoDB is on the critical path. Broker, cache, search, and model outages must
not corrupt committed authority: outbox records remain retryable, cache reads
fall back, projections replay, and optional inference returns a safe failure.
Pipeline operation acceptance also survives broker outage: its receipt, audit,
and outbox event commit together, while an application dispatcher waits for
normal outbox delivery before using the shared ingestion lease and stable run ID.
The single local member provides transaction parity and restart persistence, not
high availability. Production requires multiple voting members or managed
MongoDB, TLS/authentication, tested restore/failover, and monitored replication.

![Local deployment](diagrams/rendered/C4Deployment.svg)
