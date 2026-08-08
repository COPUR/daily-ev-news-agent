# Architecture Decision Records (ADR)

Last reviewed: 2026-08-06

This folder contains accepted architecture decisions for DDD/EDA extraction phases.

## ADR Index

| ADR | Phase | Status | Title |
|---|---|---|---|
| [ADR-0001](ADR-0001-ph0-event-envelope-observability.md) | PH-0 | Accepted | Canonical Event Envelope and Baseline Observability |
| [ADR-0002](ADR-0002-ph1-api-router-decomposition.md) | PH-1 | Accepted | API Router Decomposition and Thin Controllers |
| [ADR-0003](ADR-0003-ph2-ingestion-application-boundary.md) | PH-2 | Accepted | Ingestion Application Boundary and Connector Ports |
| [ADR-0004](ADR-0004-ph3-content-service-boundary.md) | PH-3 | Accepted | Content Service Boundary and Transition Invariants |
| [ADR-0005](ADR-0005-ph4-publishing-service-boundary.md) | PH-4 | Accepted | Publishing Service Boundary for Ranking and Post Generation |
| [ADR-0006](ADR-0006-ph5-newsletter-aggregate-boundary.md) | PH-5 | Accepted | Newsletter Aggregate/Application Separation |
| [ADR-0007](ADR-0007-ph6-llm-gateway-abstraction.md) | PH-6 | Accepted | Provider-Agnostic LLM Gateway and Policy Enforcement |
| [ADR-0008](ADR-0008-ph7-platform-admin-boundary.md) | PH-7 | Accepted | Platform Admin Boundary and Scheduler Command/Event Path |
| [ADR-0009](ADR-0009-ph8-eda-hardening-scaling-readiness.md) | PH-8 | Accepted | EDA Hardening for Idempotency, Outbox, and Scaling Readiness |
| [ADR-0010](../ADR-0010-MONGODB-NATIVE-PERSISTENCE.md) | Persistence | Accepted | MongoDB-native authoritative persistence and SQL decommission |
| [ADR-0011](../ADR-0011-NEWS-SOURCE-WORKERS.md) | Ingestion | Accepted | Lease-guarded news source workers |
| [ADR-0012](../ADR-0012-OBSERVABILITY-BACKEND.md) | Operations | Accepted | Local full-stack observability backend |
| [ADR-0013](../ADR-0013-AGENTIVE-SCRAPER-ADVISOR.md) | Ingestion AI | Accepted | Tool-free agentive scraper advisor |
| [ADR-0014](../ADR-0014-GOVERNED-SCRAPER-IMPROVEMENT-PROPOSALS.md) | Ingestion AI | Accepted | Governed scraper improvement proposals and run trace explorer |

## Template

Use this structure for new ADRs:

1. `Status`
2. `Date`
3. `Context`
4. `Decision`
5. `Consequences`
6. `Related backlog items`
