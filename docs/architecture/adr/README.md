# Architecture Decision Records (ADR)

Last updated: 2026-02-26

This folder contains accepted architecture decisions for DDD/EDA extraction phases.

## ADR Index

| ADR | Phase | Status | Title |
|---|---|---|---|
| [ADR-0001](/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0001-ph0-event-envelope-observability.md) | PH-0 | Accepted | Canonical Event Envelope and Baseline Observability |
| [ADR-0002](/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0002-ph1-api-router-decomposition.md) | PH-1 | Accepted | API Router Decomposition and Thin Controllers |
| [ADR-0003](/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0003-ph2-ingestion-application-boundary.md) | PH-2 | Accepted | Ingestion Application Boundary and Connector Ports |
| [ADR-0004](/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0004-ph3-content-service-boundary.md) | PH-3 | Accepted | Content Service Boundary and Transition Invariants |
| [ADR-0005](/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0005-ph4-publishing-service-boundary.md) | PH-4 | Accepted | Publishing Service Boundary for Ranking and Post Generation |
| [ADR-0006](/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0006-ph5-newsletter-aggregate-boundary.md) | PH-5 | Accepted | Newsletter Aggregate/Application Separation |
| [ADR-0007](/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0007-ph6-llm-gateway-abstraction.md) | PH-6 | Accepted | Provider-Agnostic LLM Gateway and Policy Enforcement |
| [ADR-0008](/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0008-ph7-platform-admin-boundary.md) | PH-7 | Accepted | Platform Admin Boundary and Scheduler Command/Event Path |
| [ADR-0009](/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/architecture/adr/ADR-0009-ph8-eda-hardening-scaling-readiness.md) | PH-8 | Accepted | EDA Hardening for Idempotency, Outbox, and Scaling Readiness |

## Template

Use this structure for new ADRs:

1. `Status`
2. `Date`
3. `Context`
4. `Decision`
5. `Consequences`
6. `Related backlog items`
