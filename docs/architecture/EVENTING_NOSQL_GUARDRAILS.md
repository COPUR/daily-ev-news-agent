# Eventing Guardrails (NoSQL + Kafka/RabbitMQ)

Last updated: 2026-02-26

## Guardrails

1. Eventing persistence is **NoSQL-only**.
2. Event transport is **Kafka or RabbitMQ only**.
3. SQL tables are not used by the event outbox and dispatcher path.
4. Broker selection follows policy:
   - RabbitMQ for background jobs, long-running tasks, and microservice command/notification delivery.
   - Kafka for high-throughput stream ingestion, replay, and near-real-time analytics pipelines.
5. RabbitMQ performance guardrail:
   - Prefer **vertical scaling** first for throughput.
   - Use horizontal clustering mainly for availability and topology needs, not as a default performance strategy.
6. Canonical event envelope is mandatory for all outbox entries:
   - `eventId`
   - `topic`
   - `key`
   - `aggregateId`
   - `correlationId`
   - `version`
   - `occurredAt`
   - `payload`

## Runtime controls

- `EVENT_GUARDRAIL_NOSQL_ONLY=true`
- `EVENT_BROKER_PROVIDER=kafka|rabbitmq`
- `EVENT_BROKER_ROUTING_MODE=fixed|policy`
- `EVENT_BROKER_GUARDRAIL_MODE=warn|strict`
- `EVENT_BROKER_RABBITMQ_TOPICS_CSV=...`
- `EVENT_BROKER_KAFKA_TOPICS_CSV=...`
- `EVENTING_NOSQL_PATH=./.runtime/eventing_engine.json`

If guardrails are violated, event broker initialization fails fast.

## NoSQL collection design (3NF-inspired)

Storage file:
- `EVENTING_NOSQL_PATH`

Collections:

1. `outboxEvents`
   - Purpose: reliable pending/processing/dispatched event journal.
   - PK: `eventId`
   - Core fields: canonical envelope + `status`, `attempts`, `maxAttempts`, `nextAttemptAt`, `claimedBy`, `claimedAt`, `dispatchedAt`, `lastError`, `source`.

2. `deadLetterEvents`
   - Purpose: dead-letter queue snapshot for events that exceeded retry budget.
   - PK: `eventId`
   - Core fields: `eventId`, `topic`, `aggregateId`, `payload`, `attempts`, `maxAttempts`, `lastError`, `firstDeadAt`, `lastDeadAt`, `deadCount`, `replayCount`, `lastReplayAt`, `status` (`dead|requeued|resolved`).

3. `deadLetterReplayAudit`
   - Purpose: replay audit trail for every dead-letter replay request.
   - PK: `id`
   - Core fields: `eventId`, `requestedAt`, `requestedBy`, `reason`, `outcome`, `previousStatus`, `nextStatus`, `attemptsBefore`, `attemptsAfter`, `errorSnapshot`.

4. `dispatchRuns`
   - Purpose: dispatcher execution audit and observability.
   - PK: `id`
   - Core fields: `consumerId`, `provider` (`kafka|rabbitmq|mixed`), `claimed`, `dispatched`, `failed`, `dead`, `status`, `startedAt`, `finishedAt`.

5. `consumerOffsets`
   - Purpose: per-consumer/topic last dispatched marker.
   - PK: `id` (`consumerId::topic`)
   - FK-style refs: `lastEventId -> outboxEvents.eventId`
   - Core fields: `consumerId`, `topic`, `lastEventId`, `lastDispatchedAt`, `updatedAt`.

## Delivery flow

1. Domain event is published.
2. Event is appended to `outboxEvents` with status `pending`.
3. Dispatcher claims due items (`pending|failed -> processing`).
4. Dispatcher publishes to Kafka/RabbitMQ.
5. Success: mark `dispatched` and update `consumerOffsets`.
6. Failure: mark `failed` (or `dead` on max attempts) with exponential backoff.
7. Dead-letter replay tooling:
   - List dead letters and audit: `npm run eventing:dlq:replay -- --list --include-audit`
   - Replay one event: `npm run eventing:dlq:replay -- --event-id=<eventId> --requested-by=<actor> --reason=<text>`
   - Replay batch: `npm run eventing:dlq:replay -- --limit=50 --requested-by=<actor> --reason=<text>`

## References

- RabbitMQ performance/high-availability tradeoffs: [CloudAMQP best practices](https://www.cloudamqp.com/blog/2017-12-29-part1-rabbitmq-best-practice.html)
