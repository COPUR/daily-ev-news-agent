# Documentation Index

This index separates current operating guidance from completed migration evidence
and immutable historical backups. The active runtime is Node.js with native
Mongoose/MongoDB persistence; Prisma, SQLite, and local JSON authorities are
decommissioned.

## Start and operate

- [Repository overview](../README.md)
- [Installation](NEWS_AGENT_INSTALLATION.md)
- [Runbook](RUNBOOK.md)
- [CI/CD](CI_CD.md)
- [Production readiness](PRODUCTION_READINESS.md)
- [Local Kubernetes](../k8s/README.md)
- [Node runtime guide](../nodejs/README.md)
- [Node documentation index](../nodejs/docs/README.md)

## Architecture and reliability

- [MongoDB-native ADR](architecture/ADR-0010-MONGODB-NATIVE-PERSISTENCE.md)
- [Lease-guarded news source workers ADR](architecture/ADR-0011-NEWS-SOURCE-WORKERS.md)
- [Observability backend ADR](architecture/ADR-0012-OBSERVABILITY-BACKEND.md)
- [OpenTelemetry collector, Grafana Tempo backend & trace correlation ADR](architecture/ADR-0023-OTEL-COLLECTOR-BACKEND-CORRELATION.md)
- [Observability architecture, SLOs, and security](architecture/OBSERVABILITY_ARCHITECTURE.md)
- [REL-004 database and delivery observability gates](architecture/REL-004-OBSERVABILITY-GATES.md)
- [Read-only Business Intelligence MCP ADR](architecture/ADR-0015-READ-ONLY-BUSINESS-INTELLIGENCE-MCP.md)
- [Business Intelligence MCP usage](BUSINESS_INTELLIGENCE_MCP.md)
- [Pipeline Operations MCP usage](PIPELINE_OPERATIONS_MCP.md)
- [Pipeline Operations MCP delivery record](PIPELINE_OPERATIONS_MCP_TODO.md)
- [Editorial HITL MCP ADR](architecture/ADR-0016-EDITORIAL-HITL-MCP.md)
- [Governed MCP X publication ADR](architecture/ADR-0017-GOVERNED-MCP-X-PUBLICATION.md)
- [Client-controlled MCP Sampling ADR](architecture/ADR-0018-CLIENT-CONTROLLED-MCP-SAMPLING.md)
- [Guarded MCP workflow notifications ADR](architecture/ADR-0019-GUARDED-MCP-WORKFLOW-NOTIFICATIONS.md)
- [MCP Roots and stateful Streamable HTTP ADR](architecture/ADR-0020-MCP-ROOTS-AND-STATEFUL-STREAMABLE-HTTP.md)
- [Governed Pipeline Operations MCP ADR](architecture/ADR-0021-GOVERNED-PIPELINE-OPERATIONS-MCP.md)
- [Editorial HITL MCP usage](EDITORIAL_HITL_MCP.md)
- [Managed X OAuth2 publishing](architecture/X_OAUTH2_PUBLISHING.md)
- [MongoDB migration runbook](architecture/NOSQL_MIGRATION_RUNBOOK.md)
- [Kubernetes state resilience](architecture/KUBERNETES_STATE_RESILIENCE.md)
- [Eventing guardrails](architecture/EVENTING_MONGODB_GUARDRAILS.md)
- [Catalog reliability](architecture/CATALOG_RELIABILITY_ENGINE.md)
- [DDD and hexagonal architecture consolidation](DDD_HEX_MICROSERVICES_REFACTOR_PLAN.md)
- [Current 47-collection domain data ownership catalogue](architecture/CURRENT_DOMAIN_DATA_OWNERSHIP.md)
- [DDD/EDA consolidation roadmap](architecture/EDA_DDD_DECOUPLING_ROADMAP_BACKLOG.md)
- [Proposed Go native AWS serverless repository plan](GO_AWS_SERVERLESS_REPOSITORY_PLAN.md)
- [Complete proposed Go/AWS serverless architecture package](aws-serverless/README.md)
  - [Solution architecture](aws-serverless/SOLUTION_ARCHITECTURE.md)
  - [Bills of materials](aws-serverless/BILL_OF_MATERIALS.md)
  - [Domain and integration architecture](aws-serverless/DOMAIN_AND_INTEGRATION_ARCHITECTURE.md)
  - [CI/CD architecture](aws-serverless/CI_CD_ARCHITECTURE.md)
  - [Implementation project plan](aws-serverless/IMPLEMENTATION_PROJECT_PLAN.md)
  - [Requirements traceability](aws-serverless/REQUIREMENTS_TRACEABILITY.md)
- [Architecture decision index](architecture/adr/README.md)
- [Engineering principles](PRINCIPLES.md)
- [Engineering harness](engineering/HARNESS.md)

## Product domains

- [CPO pricing engine](CPO_PRICING_ENGINE_HOW_IT_WORKS.md)
- [CPO bounded-context module design](CPO_PRICING_ENGINE_MICROSERVICE.md)
- [CPO analysis template](CPO_PRICING_ANALYSIS_TEMPLATE.md)
- [Şarj@TR EPDK interoperability contract](../analysis_results.md)
- [EPDK station API security analysis](EPDK_STATION_API_SECURITY_ANALYSIS.md)
- [Direct-production EPDK Postman guide](../postman/README.md)
- [DDD and hexagonal architecture status](DDD_HEX_MICROSERVICES_REFACTOR_PLAN.md)
- [AI harness plan](ai-harness/IMPLEMENTATION_PLAN.md)
- [AI harness backlog](ai-harness/BACKLOG.md)
- [Dashboard interaction audit](UI_REVISION.md)

## Historical and point-in-time evidence

These reports preserve measurements and conclusions from their stated dates.
Their collection, document, and diagram counts are not current inventory.

- [MongoDB migration and decommission report](architecture/MONGODB_MIGRATION_REPORT.md)
- [Architecture and documentation consolidation report](DOCUMENTATION_CONSOLIDATION_REPORT.md)

## Documentation maintenance

PlantUML sources and generated SVGs live under
[`nodejs/docs/diagrams/`](../nodejs/docs/diagrams/README.md) for the current
runtime and
[`docs/aws-serverless/diagrams/`](aws-serverless/diagrams/README.md) for the
proposed target. The Node guardrail
validates links, storage terminology, route coverage, required source blocks, and
expected render existence. PlantUML syntax must currently be compiled separately;
fresh-render comparison is tracked by `PLAT-001`:

```bash
node scripts/check_docs_integrity.mjs
plantuml -checkonly nodejs/docs/diagrams/*.puml docs/aws-serverless/diagrams/*.puml
```

Files under `nodejs/migration-backups/` are recovery or historical evidence.
They are intentionally excluded from active documentation refactoring and must
not be treated as executable guidance.
