# REL-004 Database and Delivery Observability Gates

Status: implemented locally on 2026-08-22. Production alert delivery remains
subject to the production profile and REL-001/REL-002 infrastructure gates.

## Workload and correctness boundary

MongoDB remains the only authoritative write path. Metrics, Prometheus,
Alertmanager, and Grafana are derived operational views; loss of any of them
must not reject, roll back, replay, publish, or otherwise change an accepted
transaction. Kafka/Redpanda, RabbitMQ, Redis, and Elasticsearch remain derived
delivery or projection paths.

The initial workload assumptions are one application process, a 40-connection
MongoDB pool, a two-second event outbox poll, and a 30-second reliability
collection interval. The collector performs two bounded administrative reads,
eighteen indexed status/oldest-row reads per interval, and no unbounded status
aggregation, all with a five-second client timeout. This is less than 0.7
collection queries per second before horizontal replication; production
capacity review must multiply this load by
the number of application replicas or move server-wide collection to one
dedicated metrics workload.

## Signals, thresholds, and ownership

| Signal | Source | Initial threshold | `for` | Owner |
| --- | --- | --- | --- | --- |
| Query latency | Payload-blind MongoDB command histogram for bounded query commands | p95 > 250 ms with non-idle traffic | 10 min | `data-reliability` |
| Pool saturation | Driver checkout/max gauges and wait queue | > 80% or a non-empty continuous wait queue | 10 min | `data-reliability` |
| Working set | WiredTiger current/max cache bytes | > 85% | 15 min | `data-reliability` |
| Disk | Kubernetes MongoDB PVC usage | warning > 85%; critical > 92% | 15/5 min | `platform-reliability` / `data-reliability` |
| Replication lag | Primary and data-bearing secondary optimes | > 30 s | 5 min | `data-reliability` |
| Transaction aborts | Final authoritative transaction outcomes | >= 3 aborts/15 min and > 10% | 5 min | `data-reliability` |
| Outbox age | Oldest pending/processing/failed row across event, catalog projection, and catalog broker outboxes | > 300 s | 10 min | `platform-reliability` |
| DLQ | Open authoritative `event_dead_letters` rows | > 0 | 5 min | `platform-reliability` |
| Collection blind spot | Per-collector last-run status | unavailable | 10 min | `platform-reliability` |

These are conservative bootstrap thresholds, not claims about measured
production baselines. Review them after at least fourteen representative days
using p50/p95/p99 distributions, alert frequency, incident correlation, and
known maintenance windows. Changes require updating both the Prometheus rule
and its threshold contract test.

## Instrumentation and data policy

- Command monitoring records only a bounded command class, `success`/`failed`,
  and duration. Command documents, collection/database names, replies, errors,
  actor IDs, event IDs, URLs, and payloads are never metric labels.
- Pool metrics aggregate driver events without exposing server addresses.
- Transaction counters observe the final result returned by the transaction
  wrapper, not broker delivery semantics.
- Outbox/DLQ gauges are recalculated from MongoDB authority. A collector failure
  leaves the last sample in place and sets its collector health to zero, so a
  stale value cannot be presented as current evidence without a visible alert.
- The oldest-undelivered queries are backed by explicit `status + createdAt`
  indexes for the event, catalog-projection, and catalog-broker paths; the
  query-plan gate rejects collection scans or an unbounded scan budget.
- `serverStatus` and `replSetGetStatus` currently use the application connection
  in the unauthenticated local profile. REL-002 production design must give
  those operations to a distinct, short-lived monitoring identity or exporter;
  the application data identity must not receive a broad administrative role.
- A mongos endpoint cannot prove member lag. The embedded replication collector
  fails visibly in that topology until a direct-member metrics adapter is
  configured.

## Failure matrix

| Failure | Authoritative effect | Observable behavior | Required response |
| --- | --- | --- | --- |
| Prometheus/Grafana unavailable | None | History/dashboard/alerts pause | Restore telemetry; do not replay domain work |
| One collector query times out or is denied | None | Named collector becomes `up=0`; last value is stale | Fix access/topology; validate timestamp before diagnosis |
| MongoDB primary unavailable | Authoritative commands fail according to existing transaction behavior | Command failures, aborts, lag/collector alert | Follow Mongo recovery gate; never promote a derived store |
| Secondary lag | Majority durability and recovery margin at risk | Replication lag critical alert | Stop nonessential bulk work; inspect member health and capacity |
| Broker unavailable | Accepted event stays recoverable in MongoDB outbox | Outbox age rises; DLQ may follow retry exhaustion | Restore broker/dispatcher, then allow normal idempotent dispatch |
| Collector overlap | None | Second poll is skipped | Investigate if a 30-second poll routinely exceeds its interval |
| Alertmanager receiver unavailable | None | Prometheus still evaluates rules; delivery pauses | Restore receiver and run notification test |

## Alternatives and production gates

A generic agent, model-based anomaly detector, and direct broker-derived
authority were rejected: none is required to measure these deterministic
signals, and each would weaken failure reasoning. A MongoDB exporter remains a
valid production adapter once REL-002 defines its workload identity and network
policy; it must preserve these metric contracts or update dashboards and tests
atomically.

Release evidence consists of the focused Vitest contracts, TypeScript build,
Grafana JSON validation, rendered Kubernetes/Helm guardrails, `verify:fast`, and
an Alertmanager delivery drill in the target environment. The local
Alertmanager null receiver does not prove production notification delivery.
