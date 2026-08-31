# Daily EV News Agent Node Documentation

These documents describe the active Node.js/MongoDB runtime. Historical
Prisma/SQLite material is retained only in migration backups and is not operating
guidance.

## Architecture

- [Architecture and persistence rules](ARCHITECTURE_UML.md)
- [C4 application containers and deployment](C4_TIER2_APPLICATION.md)
- [Data journey](DATA_JOURNEY.md)
- [Integration map](INTEGRATION_MAP.md)
- [Dependency map](DEPENDENCY_MAP.md)
- [Implementation guide](IMPLEMENTATION_DOCUMENTATION.md)
- [Use-case sequence catalogue](USE_CASE_SEQUENCE_DIAGRAMS.md)
- [PlantUML sources and SVG renders](diagrams/README.md)

## Interfaces and security

- [API catalogue](API_CATALOGUE.md)
- [Şarj@TR EPDK interoperability contract](../../analysis_results.md)
- [EPDK station API security analysis](../../docs/EPDK_STATION_API_SECURITY_ANALYSIS.md)
- [Direct-production EPDK Postman guide](../../postman/README.md)
- [Governed Pipeline Operations MCP](../../docs/PIPELINE_OPERATIONS_MCP.md)
- [Eventing pub/sub catalogue](EVENTING_PUBSUB_CATALOG.md)
- [Security architecture](SECURITY_ARCHITECTURE_UML.md)
- [RBAC and token management](SECURITY_RBAC_TOKEN_MANAGEMENT.md)

## Delivery and operations

- [Runtime operations](RUNTIME_OPERATIONS.md)
- [Deployment guide](DEPLOYMENT_GUIDE.md)
- [CI/CD](CI_CD.md)
- [Smoke test](SMOKE_TEST.md)
- [UAT workflows](UAT_WORKFLOWS.md)
- [Technical debt register](TECH_DEBT_REGISTER.md)

## Source-of-truth boundaries

- Runtime code: `nodejs/src/`
- Persistence schemas/indexes: `nodejs/src/infrastructure/mongodb/`
- Deployment: `docker-compose.yml`, `nodejs/docker-compose.yml`, and `k8s/`
- Release gates: `.github/workflows/ci.yml`, `nodejs/package.json`, and `scripts/`
- Completed migration evidence:
  [`../../docs/architecture/MONGODB_MIGRATION_REPORT.md`](../../docs/architecture/MONGODB_MIGRATION_REPORT.md)

Run `node ../scripts/check_docs_integrity.mjs` from `nodejs/` after editing any
Markdown, PlantUML source, route inventory, or generated SVG.
