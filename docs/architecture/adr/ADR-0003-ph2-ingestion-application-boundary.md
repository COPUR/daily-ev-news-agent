# ADR-0003: PH-2 Ingestion Application Boundary and Connector Ports

## Status
Accepted

## Date
2026-02-26

## Context
Ingestion steps were embedded in `pipeline.ts` with direct connector calls and mixed persistence logic.
This blocked independent testing and reusable ingestion workflows.

## Decision
Introduce ingestion application service and explicit connector ports:

- ingestion application use cases
- connector registry (`RSS`, `Scrape`, `X`, `Grok`)
- pipeline integration through ingestion boundary only

Emit ingestion lifecycle events through canonical envelope + outbox.

## Consequences
- Positive: ingestion domain is testable without full pipeline side effects.
- Positive: connector behavior can be validated with fixture-driven tests.
- Tradeoff: additional adapter layer and event contract upkeep.

## Related backlog items
- `DDD-EDA-004`
- `DDD-EDA-005`
