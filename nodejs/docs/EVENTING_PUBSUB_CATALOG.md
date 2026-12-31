# Eventing Pub/Sub Catalog

This catalog documents the Node eventing topology for local Kafka + outbox operation.

## 1) Kafka Producer Partitioner

- Broker client: `kafkajs`
- Producer partitioner: `Partitioners.LegacyPartitioner` (when available)
- Source: `src/services/eventing/broker.ts`

Why:
- Keeps deterministic partition behavior stable across KafkaJS versions.

## 2) Published Kafka Topics

| Topic | Producer | Message Key | Classification |
|---|---|---|---|
| `news.raw.ingested` | Pipeline ingestion | `source:{sourceId}` | Domain/integration event |
| `ingestion.completed` | Pipeline ingestion | `runId` | Process/application event |
| `dedup.run.requested` | Content app + Dedup service | `runId` | Command/process event |
| `dedup.candidates.loaded` | Dedup service | `runId` | Internal process event |
| `dedup.clustering.completed` | Dedup service | `runId` | Internal process event |
| `dedup.persistence.completed` | Dedup service | `runId` | Internal process event |
| `dedup.run.completed` | Dedup service | `runId` | Domain/process completion event |
| `dedup.run.failed` | Dedup service | `runId` | Process failure event |
| `pricing.scrape.requested` | CPO orchestrator | `tenantId` | Command/process event |
| `pricing.scrape.completed` | CPO orchestrator | `tenantId` | Process event |
| `pricing.scrape.failed` | CPO orchestrator | `tenantId` | Process failure event |
| `pricing.aggregation.completed` | CPO orchestrator | `tenantId` | Process event |
| `pricing.notification.created` | CPO orchestrator | `tenantId` | Domain/integration event |
| `scraper.improvement.implementation.requested.v1` | Scraper improvement application | `proposalId` | Internal application command |
| `pipeline.operation.requested.v1` | Pipeline operations service | `commandId` | Transactional command/outbox event verified by `eventing:smoke:e2e` |

Notes:
- Scheduler command/events (`scheduler.*`) are in-memory scheduler journal events, not Kafka topics.
- Local Kubernetes provisions the complete contract catalog explicitly through
  `redpanda-event-topics`; runtime auto-creation is not relied upon.
- Scraper implementation approval writes the proposal transition and this
  command atomically to MongoDB. Kafka availability is not on the HTTP critical
  path; the existing outbox dispatcher provides at-least-once delivery.
- The scraper command uses the KafkaJS `LegacyPartitioner` with `proposalId` as
  key, preserving aggregate ordering. Consumers must additionally claim an
  inbox/idempotency key before mutating authority.

## 3) DDD Suitability

Current state is acceptable for pragmatic event-driven workflows:
- Topic naming is bounded-context friendly (`dedup.*`, `pricing.*`, `ingestion/news.*`).
- Outbox persistence prevents publish loss and supports replay/dead-letter handling.

Gaps for strict DDD contracts:
- Some step-level events are implementation-detail events (`dedup.candidates.loaded`, `dedup.clustering.completed`, `dedup.persistence.completed`, `ingestion.completed`).
- These are useful operationally but should generally remain internal-facing.

Recommended direction:
1. Keep step events for internal observability and workflow control.
2. Mark only integration-safe events as external contracts (for example `news.raw.ingested`, `dedup.run.completed`, `pricing.notification.created`).
3. Require explicit contract versioning for integration-facing payloads.

## 4) Local Ops Scripts

From `$REPO_ROOT/nodejs`:

```bash
npm run eventing:kafka:up
npm run eventing:kafka:status
npm run eventing:kafka:topics
npm run eventing:init
```

Replay dead letters during init:

```bash
npm run eventing:init:replay
```

Run end-to-end business mutation, outbox dispatch, consume, duplicate, crash-after-effect, and dead-letter replay verification (writes `nodejs/.runtime/eventing-e2e-evidence.json`):

```bash
npm run eventing:smoke:e2e
```

Shutdown:

```bash
npm run eventing:kafka:down
```
