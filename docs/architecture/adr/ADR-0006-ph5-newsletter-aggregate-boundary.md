# ADR-0006: PH-5 Newsletter Aggregate/Application Separation

## Status
Accepted

## Date
2026-02-26

## Context
`newsletterStore.ts` mixed aggregate rules, persistence, workflow, and route concerns.
Route handlers also executed business workflow directly.

## Decision
Separate newsletter domain into:

- aggregate-centric application service
- repository and adapter ports
- route layer limited to validation and command dispatch

Move workflow operations (including TR conversion) into newsletter service use cases.

## Consequences
- Positive: aggregate transitions and versioning behavior are protected by one service boundary.
- Positive: API routes remain thin and consistent.
- Tradeoff: migration of legacy route paths required incremental adaptation.

## Related backlog items
- `DDD-EDA-009`
- `DDD-EDA-010`
