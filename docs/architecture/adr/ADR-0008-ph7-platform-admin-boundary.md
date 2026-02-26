# ADR-0008: PH-7 Platform Admin Boundary and Scheduler Command/Event Path

## Status
Accepted

## Date
2026-02-26

## Context
Auth, scheduler controls, and runtime admin concerns were cross-cutting and tightly coupled.
Scheduler execution behavior needed command/event semantics instead of direct cross-service invocation.

## Decision
Define Platform Admin boundary with explicit ports/adapters for:

- internal auth (token/session policies)
- scheduler status and job dispatch operations
- runtime config/secrets administration

Expose scheduler behavior through command/event path and standardized service interface.

## Consequences
- Positive: platform controls are reusable and isolated from business APIs.
- Positive: auth and scheduler lifecycle become easier to validate in tests.
- Tradeoff: adapter/port maintenance overhead for platform modules.

## Related backlog items
- `DDD-EDA-013`
- `DDD-EDA-014`
