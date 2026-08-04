# Diagram Sources

PlantUML source files for architecture/security documentation.

## Files

1. `architecture-system-context.puml`
2. `architecture-system-context.uml`
3. `security-auth-flow.puml`
4. `security-auth-flow.uml`
5. `news-x-publishing.puml`
6. `news-x-publishing.uml`
7. `c4-system-context.puml` - C4 Level 1 system context
8. `c4-container.puml` - C4 Level 2 application container view
9. `c4-deployment.puml` - C4 secured local deployment view
10. `c4-dynamic-pipeline.puml` - C4 ingestion and per-news publication flow

## Workflow Sequence Sources

1. `sequence-wf01-03-bootstrap.puml`
2. `sequence-wf04-10-health-observability.puml`
3. `sequence-wf05-06-source-management.puml`
4. `sequence-wf07-09-pipeline-execution.puml`
5. `sequence-wf11-article-review.puml`
6. `sequence-wf12-14-newsletter-authoring.puml`
7. `sequence-wf15-16-newsletter-publication.puml`
8. `sequence-wf16a-per-news-publication.puml`
9. `sequence-wf17-lifecycle-recovery.puml`
10. `sequence-wf18-runtime-administration.puml`
11. `sequence-wf19-local-llm.puml`
12. `sequence-wf20-23-delivery-operations.puml`

Rendered sequence diagrams are versioned as SVG under `rendered/`. The source-to-render and workflow/use-case mapping is documented in `../USE_CASE_SEQUENCE_DIAGRAMS.md`.

Legacy diagrams keep both `.puml` and `.uml` variants for tooling compatibility. C4 diagrams use the canonical `.puml` extension only.

The C4 sources use PlantUML's bundled C4 standard library and therefore do not depend on an unpinned remote include.

Validate and render the C4 sources from the repository root:

```bash
plantuml -checkonly nodejs/docs/diagrams/c4-*.puml
plantuml -tsvg nodejs/docs/diagrams/c4-*.puml
```

Validate and render workflow sequences:

```bash
plantuml -checkonly nodejs/docs/diagrams/sequence-*.puml
cd nodejs/docs/diagrams
plantuml -tsvg -o rendered sequence-*.puml
```
