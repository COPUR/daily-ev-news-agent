# Eventing Guardrails (MongoDB + Kafka/RabbitMQ)

Last reviewed: 2026-08-06

## Guardrails

1. Eventing persistence is **MongoDB-only**.
2. Event transport is **Kafka or RabbitMQ only**.
3. SQL tables are not used by the event outbox and dispatcher path.
4. Broker selection follows policy:
   - RabbitMQ for background jobs, long-running tasks, and microservice command/notification delivery.
   - Kafka for high-throughput stream ingestion, replay, and near-real-time analytics pipelines.
5. RabbitMQ performance guardrail:
   - Prefer **vertical scaling** first for throughput.
   - Use horizontal clustering mainly for availability and topology needs, not as a default performance strategy.
6. Canonical event envelope is mandatory for all outbox entries (amended by ADR-0001 / `PLAT-011`):
   - `eventId`
   - `idempotencyKey`
   - `topic`
   - `key`
   - `aggregateId`
   - `correlationId`
   - `schemaVersion` (explicit contract/schema revision >= 1)
   - `aggregateVersion` (explicit aggregate revision >= 1, or `null` for non-aggregate topics)
   - `version` (deprecated overlap alias emitted only when `EVENT_ENVELOPE_VERSION_MODE=overlap`; omitted in `strict` mode)
   - `occurredAt`
   - `payload`

## Runtime controls

- `EVENT_GUARDRAIL_MONGODB_ONLY=true`
- `EVENT_ENVELOPE_VERSION_MODE=overlap|strict`
- `EVENT_ENVELOPE_DEPRECATION_SUNSET_AT=2027-06-30T00:00:00.000Z`
- `EVENT_BROKER_PROVIDER=kafka|rabbitmq`
- `EVENT_BROKER_ROUTING_MODE=fixed|policy`
- `EVENT_BROKER_GUARDRAIL_MODE=warn|strict`
- `EVENT_BROKER_RABBITMQ_TOPICS_CSV=...`
- `EVENT_BROKER_KAFKA_TOPICS_CSV=...`

If guardrails are violated, event broker initialization fails fast.

## MongoDB collection design (reference-first)

Storage authority: MongoDB replica set configured by `MONGODB_URI`.

Collections:

1. `event_outbox`
   - Purpose: reliable pending/processing/dispatched event journal.
   - Identity: `eventId`; unique delivery guard: `(topic, idempotencyKey)`.
   - Core fields: canonical envelope + `status`, `attempts`, `maxAttempts`, `nextAttemptAt`, `claimedBy`, `claimedAt`, `dispatchedAt`, `lastError`, `source`.

2. `event_dead_letters`
   - Purpose: dead-letter queue snapshot for events that exceeded retry budget.
   - Identity/reference: `eventId -> event_outbox.eventId`.
   - Core fields: `eventId`, `topic`, `aggregateId`, `payload`, `attempts`, `maxAttempts`, `lastError`, `firstDeadAt`, `lastDeadAt`, `deadCount`, `replayCount`, `lastReplayAt`, `status` (`dead|requeued|resolved`).

3. `event_replay_audit`
   - Purpose: replay audit trail for every dead-letter replay request.
   - Identity: `id`.
   - Core fields: `eventId`, `requestedAt`, `requestedBy`, `reason`, `outcome`, `previousStatus`, `nextStatus`, `attemptsBefore`, `attemptsAfter`, `errorSnapshot`.

4. `event_dispatch_runs`
   - Purpose: dispatcher execution audit and observability.
   - Identity: `id`.
   - Core fields: `consumerId`, `provider` (`kafka|rabbitmq|mixed`), `claimed`, `dispatched`, `failed`, `dead`, `status`, `startedAt`, `finishedAt`.

5. `event_consumer_offsets`
   - Purpose: per-consumer/topic last dispatched marker.
   - Identity: `id` (`consumerId::topic`).
   - Reference: `lastEventId -> event_outbox.eventId`.
   - Core fields: `consumerId`, `topic`, `lastEventId`, `lastDispatchedAt`, `updatedAt`.

## Delivery flow

1. An application use case creates a validated domain/integration event.
2. Business state and the `event_outbox` document commit in the same MongoDB
   transaction with status `pending`.
3. Dispatcher claims due items (`pending|failed -> processing`).
4. Dispatcher publishes to Kafka/RabbitMQ.
5. Success: mark `dispatched` and update `event_consumer_offsets`.
6. Failure: mark `failed` (or `dead` on max attempts) with exponential backoff.
7. Dead-letter replay tooling:
   - List dead letters and audit: `npm run eventing:dlq:replay -- --list --include-audit`
   - Replay one event: `npm run eventing:dlq:replay -- --event-id=<eventId> --requested-by=<actor> --reason=<text>`
   - Replay batch: `npm run eventing:dlq:replay -- --limit=50 --requested-by=<actor> --reason=<text>`

## References

- RabbitMQ performance/high-availability tradeoffs: [CloudAMQP best practices](https://www.cloudamqp.com/blog/2017-12-29-part1-rabbitmq-best-practice.html)
