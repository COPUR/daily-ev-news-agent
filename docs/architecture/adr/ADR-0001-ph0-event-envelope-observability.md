# ADR-0001: PH-0 Canonical Event Envelope and Baseline Observability

## Status
Accepted

## Date
2026-02-26

## Context
The platform needed a shared event contract before domain extraction and event-driven integration.
Without a canonical envelope, each emitter used ad hoc payload shapes and inconsistent metadata.

## Decision
Adopt one canonical envelope for all domain events with required metadata:

- `eventId`
- `idempotencyKey`
- `topic`
- `key`
- `aggregateId`
- `correlationId`
- `version`
- `occurredAt`
- `payload`

Standardize structured logs with correlation fields and enforce contract usage in emitters.

## Consequences
- Positive: consistent event contracts across CPO, Dedup, ingestion, and scheduler flows.
- Positive: easier traceability and replay safety with explicit idempotency metadata.
- Tradeoff: migration overhead for old producers and tests.

## Related backlog items
- `DDD-EDA-001`
- `DDD-EDA-005`
- `DDD-EDA-015`
