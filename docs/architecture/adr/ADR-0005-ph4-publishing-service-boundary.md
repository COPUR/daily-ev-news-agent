# ADR-0005: PH-4 Publishing Service Boundary for Ranking and Post Generation

## Status
Accepted

## Date
2026-02-26

## Context
Ranking and post generation were directly orchestrated in the pipeline transaction flow.
Publishing behavior could not evolve independently from ingestion internals.

## Decision
Extract publishing use cases into dedicated service boundary:

- ranking orchestration
- post generation orchestration
- persistence behind publishing adapter/port

Pipeline now calls publishing boundary instead of internal ranking/post functions.

## Consequences
- Positive: publishing policy and score behavior can be evolved independently.
- Positive: easier deterministic test coverage for ranking and output payloads.
- Tradeoff: coordination contracts between pipeline and publishing must stay stable.

## Related backlog items
- `DDD-EDA-008`
