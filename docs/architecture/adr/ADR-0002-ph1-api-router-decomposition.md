# ADR-0002: PH-1 API Router Decomposition and Thin Controllers

## Status
Accepted

## Date
2026-02-26

## Context
`api.ts` had become a monolithic route file with mixed concerns and embedded workflow logic.
This created high coupling, difficult testing, and merge conflicts.

## Decision
Split API endpoints into domain routers and keep controllers thin:

- `platformAdmin` router
- `health` router
- `sources` router
- `localLlm` router

Use shared route helpers for error handling and request/response shaping.

## Consequences
- Positive: smaller change surface and clearer ownership by domain.
- Positive: route-level testing is isolated and easier to reason about.
- Tradeoff: more files and router wiring in composition layer.

## Related backlog items
- `DDD-EDA-003`
- `DDD-EDA-014`
