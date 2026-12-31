# Architecture Decision Records (ADR)

Last reviewed: 2026-08-31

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
| [ADR-0015](../ADR-0015-READ-ONLY-BUSINESS-INTELLIGENCE-MCP.md) | Business intelligence | Accepted | Read-only Business Intelligence MCP |
| [ADR-0016](../ADR-0016-EDITORIAL-HITL-MCP.md) | Editorial | Accepted | Editorial HITL MCP |
| [ADR-0017](../ADR-0017-GOVERNED-MCP-X-PUBLICATION.md) | Publishing | Accepted | Governed MCP X publication |
| [ADR-0018](../ADR-0018-CLIENT-CONTROLLED-MCP-SAMPLING.md) | Editorial AI | Accepted | Client-controlled MCP Sampling |
| [ADR-0019](../ADR-0019-GUARDED-MCP-WORKFLOW-NOTIFICATIONS.md) | Operations | Accepted | Guarded MCP workflow notifications |
| [ADR-0020](../ADR-0020-MCP-ROOTS-AND-STATEFUL-STREAMABLE-HTTP.md) | MCP security | Accepted | MCP Roots and stateful Streamable HTTP |
| [ADR-0021](../ADR-0021-GOVERNED-PIPELINE-OPERATIONS-MCP.md) | Pipeline operations | Accepted | Governed Pipeline Operations MCP |

## Proposed ADRs Awaiting Approval

| ADR | Phase | Status | Title |
|---|---|---|---|
| [ADR-0022](../ADR-0022-5N1K-MEDIA-X-VAULT-PLATFORM.md) | Media & Vault | Proposed | 5N1K Turkish Media/X Pipeline, Social Credentials Vault & 5-Screen Dashboard Platform |
| [ADR-0023](../ADR-0023-MONGODB-SHARDING-REASSESSMENT-AND-ACTIVATION-GATES.md) | Distribution (`PLAT-004`) | Proposed | MongoDB Sharding Reassessment, Activation Gates, and Operational Governance |

## Template

Use this structure for new ADRs:

1. `Status`
2. `Date`
3. `Context`
4. `Decision`
5. `Consequences`
6. `Related backlog items`

## Proposed Go/AWS decision package

The existing ADRs above govern the current Node/MongoDB runtime. Proposed Go/AWS
decisions are not accepted ADRs and must not be added to the accepted table until
Gate G0. Their required topics, evidence, and sequencing are defined by the
[AWS serverless architecture package](../../aws-serverless/README.md) and
[implementation project plan](../../aws-serverless/IMPLEMENTATION_PROJECT_PLAN.md).
