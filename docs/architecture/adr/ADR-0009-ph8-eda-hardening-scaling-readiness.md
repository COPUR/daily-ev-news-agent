# ADR-0009: PH-8 EDA Hardening for Idempotency, Outbox, and Scaling Readiness

## Status
Accepted

## Date
2026-02-26

## Context
Horizontal scaling and at-least-once delivery require deterministic duplicate handling, replay safety,
and reliable broker dispatch semantics.

## Decision
Adopt PH-8 eventing hardening baseline:

- NoSQL outbox collections with dispatcher worker
- broker guardrails: Kafka or RabbitMQ only, policy-based topic routing
- `idempotencyKey` in canonical envelope and outbox dispatch headers/payload
- duplicate-safe consumer behavior in event buses
- dead-letter collection and replay audit model in outbox storage

## Consequences
- Positive: duplicate deliveries no longer cause state divergence in covered consumers.
- Positive: scaling readiness improves with explicit replay/idempotency metadata.
- Tradeoff: more eventing state and operational tooling to maintain.

## Related backlog items
- `DDD-EDA-002`
- `DDD-EDA-015`
- `DDD-EDA-016`
- `DDD-EDA-021`
