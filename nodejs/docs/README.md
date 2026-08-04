# Daily EV News Agent Node Documentation

This folder contains the active, implementation-level documentation for the Node.js runtime.

## Documents

- `C4_TIER2_APPLICATION.md`
  - C4 Level 2 application/container architecture
  - Container responsibilities, data ownership, trust boundaries, and interfaces
  - Availability, horizontal-scaling constraints, deployment profiles, and current event-atomicity gap
  - Context, container, deployment, and dynamic PlantUML source map

- `USE_CASE_SEQUENCE_DIAGRAMS.md`
  - Step-level sequence diagrams for every documented workflow and architecture use case
  - Success, authorization, guardrail, persistence, provider-failure, retry, and rollback paths
  - Authoritative PUML sources with rendered SVG artifacts

- `ARCHITECTURE_UML.md`
  - System context
  - Component design
  - Use cases
  - UML diagrams (class, state, sequence)
  - Architecture and diagram source map

- `API_CATALOGUE.md`
  - Route-level endpoint inventory
  - Root and `/api` mount behavior
  - Auth mode and protected-route mapping

- `INTEGRATION_MAP.md`
  - Inbound/outbound integration boundaries
  - Provider and connector mapping
  - Health probe and observability coverage
  - Error/recovery paths

- `DEPENDENCY_MAP.md`
  - Runtime package dependency layers
  - Internal module dependency graph
  - Critical-path dependency chains
  - Upgrade and risk notes

- `IMPLEMENTATION_DOCUMENTATION.md`
  - Module-by-module implementation details
  - Pipeline and newsletter runtime behavior
  - Dashboard and persistence implementation
  - Extension and customization guide

- `DATA_JOURNEY.md`
  - End-to-end data lineage from source ingestion to posting
  - Stage-by-stage transformations and persistence boundaries
  - Lineage IDs, auditability, and recovery paths

- `RUNTIME_OPERATIONS.md`
  - Startup and runtime behavior
  - Scheduler and pipeline execution model
  - Health, observability, logs, and runbooks
  - Runtime config and secrets operations

- `SECURITY_RBAC_TOKEN_MANAGEMENT.md`
  - OAuth2.1 + PKCE + DPoP API security model
  - RBAC role/scope policy matrix
  - Token lifecycle management controls
  - Keycloak and operational security notes

- `SECURITY_ARCHITECTURE_UML.md`
  - Security context and trust boundaries
  - OAuth2.1 + PKCE + DPoP sequence flow
  - Internal admin secret lifecycle sequence
  - Guardrail-aligned secret handling notes

- `TECH_DEBT_REGISTER.md`
  - Active technical debt inventory
  - Log-backed evidence and impact
  - Measurable exit criteria linked to backlog IDs

- `diagrams/`
  - PlantUML sources (`.puml` and `.uml`) for architecture/security diagrams
  - Compatible with non-Mermaid renderers and offline diagram generation

- `DEPLOYMENT_GUIDE.md`
  - Local and container deployment models
  - Release/rollback process
  - Storage persistence and backup strategy
  - Hardening checklist

- `CI_CD.md`
  - Current GitHub Actions pipelines
  - CI gates and local parity commands
  - Release flow for the Node image

- `SMOKE_TEST.md`
  - Latest manual smoke test results
  - Required post-pull operational updates
  - Gitpod/dashboard and Local LLM runtime notes

- `UAT_WORKFLOWS.md`
  - Consolidated documented use case/workflow inventory
  - Automated UAT command + report output
  - Coverage map and manual UAT checklist

## Scope

These docs reflect the Node runtime under:

- `src/`
- `prisma/schema.prisma`
- `.github/workflows/ci.yml`
- `Dockerfile` and `docker-compose.yml`
