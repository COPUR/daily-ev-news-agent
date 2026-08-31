# Architecture Diagram Sources

PlantUML is the canonical source for repository architecture renders. Markdown
documents may also contain small Mermaid views, but every system, container,
deployment, security, publication, and workflow diagram is generated from the
sources in this directory.

## Canonical diagrams

| Scope | Source | Render |
| --- | --- | --- |
| System overview | `architecture-system-context.puml` | `rendered/ArchitectureSystemContext.svg` |
| C4 system context | `c4-system-context.puml` | `rendered/C4SystemContext.svg` |
| C4 containers | `c4-container.puml` | `rendered/C4Container.svg` |
| Docker Desktop Kubernetes deployment | `c4-deployment.puml` | `rendered/C4Deployment.svg` |
| Metrics, logs, traces, and alerts | `c4-observability.puml` | `rendered/ObservabilityC4Container.svg` |
| Pipeline/publication interaction | `c4-dynamic-pipeline.puml` | `rendered/C4DynamicPipeline.svg` |
| Per-news X publication | `news-x-publishing.puml` | `rendered/NewsXPublishing.svg` |
| Authentication and secrets | `security-auth-flow.puml` | `rendered/SecurityAuthFlow.svg` |
| WF-01..24 sequences | `sequence-*.puml` | `rendered/Sequence*.svg` |
| Observability incident correlation | `sequence-observability-incident.puml` | `rendered/ObservabilityIncidentSequence.svg` |

The `.puml` files describe the current MongoDB-native runtime. Historical
Prisma/SQLite diagrams are intentionally frozen under
`nodejs/migration-backups/decommissioned-artifacts-20260805/` and are not active
architecture documentation.

## Validate and render

From the repository root:

```bash
plantuml -checkonly nodejs/docs/diagrams/*.puml
plantuml -tsvg -o rendered nodejs/docs/diagrams/*.puml
node scripts/check_docs_integrity.mjs
```

Do not edit generated SVGs directly. A source change is complete only when the
matching render is regenerated and the documentation integrity check passes.
