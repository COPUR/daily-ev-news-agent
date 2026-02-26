# ADR-0004: PH-3 Content Service Boundary and Transition Invariants

## Status
Accepted

## Date
2026-02-26

## Context
Normalization, enrichment, and status transitions were spread across routes, pipeline steps, and dedup adapters.
This caused hidden coupling and transition rule drift.

## Decision
Create content domain boundary with explicit invariants:

- content application service for normalization/enrichment use cases
- status transition invariants enforced via content rules
- dedup request event emission through content boundary (`dedup.run.requested`)

## Consequences
- Positive: transition rules are centralized and deterministic.
- Positive: dedup trigger is decoupled from direct function calls.
- Tradeoff: more explicit contracts between content and downstream consumers.

## Related backlog items
- `DDD-EDA-006`
- `DDD-EDA-007`
