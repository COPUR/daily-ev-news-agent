# Use-case Sequence Diagrams

The diagrams below cover WF-01 through WF-24 and UC1 through UC9. Related
workflows share a source when they use the same participants and transaction
boundary.

| Workflows / use cases | Source | Render |
| --- | --- | --- |
| WF-01..03 bootstrap | `diagrams/sequence-wf01-03-bootstrap.puml` | [Bootstrap](diagrams/rendered/SequenceBootstrap.svg) |
| WF-04, WF-10 health/observability | `diagrams/sequence-wf04-10-health-observability.puml` | [Health and observability](diagrams/rendered/SequenceHealthObservability.svg) |
| WF-05..06 / UC1 source management | `diagrams/sequence-wf05-06-source-management.puml` | [Source management](diagrams/rendered/SequenceSourceManagement.svg) |
| WF-07..09 / UC2, UC8 pipeline | `diagrams/sequence-wf07-09-pipeline-execution.puml` | [Pipeline execution](diagrams/rendered/SequencePipelineExecution.svg) |
| WF-11 / UC3 article review | `diagrams/sequence-wf11-article-review.puml` | [Article review](diagrams/rendered/SequenceArticleReview.svg) |
| WF-12..14 / UC4 authoring | `diagrams/sequence-wf12-14-newsletter-authoring.puml` | [Newsletter authoring](diagrams/rendered/SequenceNewsletterAuthoring.svg) |
| WF-15..16 / UC5, UC6 publication | `diagrams/sequence-wf15-16-newsletter-publication.puml` | [Newsletter publication](diagrams/rendered/SequenceNewsletterPublication.svg) |
| WF-16A / UC6A per-news publication | `diagrams/sequence-wf16a-per-news-publication.puml` | [Per-news publication](diagrams/rendered/SequencePerNewsPublication.svg) |
| WF-16B MCP HITL X publication | `diagrams/sequence-wf16b-mcp-hitl-x-publication.puml` | [MCP HITL X publication](diagrams/rendered/SequenceMcpHitlXPublication.svg) |
| WF-17 / UC7 lifecycle recovery | `diagrams/sequence-wf17-lifecycle-recovery.puml` | [Lifecycle recovery](diagrams/rendered/SequenceLifecycleRecovery.svg) |
| WF-18 runtime administration | `diagrams/sequence-wf18-runtime-administration.puml` | [Runtime administration](diagrams/rendered/SequenceRuntimeAdministration.svg) |
| WF-19 local LLM | `diagrams/sequence-wf19-local-llm.puml` | [Local LLM](diagrams/rendered/SequenceLocalLlm.svg) |
| WF-20..23 delivery operations | `diagrams/sequence-wf20-23-delivery-operations.puml` | [Delivery operations](diagrams/rendered/SequenceDeliveryOperations.svg) |
| WF-24 / UC9 governed pipeline MCP | `diagrams/sequence-wf24-pipeline-operations-mcp.puml` | [Pipeline operations MCP](diagrams/rendered/SequencePipelineOperationsMcp.svg) |

## Shared write contract

The target write contract validates input at the boundary, invokes an application
service through a port, executes a native MongoDB operation, and commits any
required outbox event with the owning business mutation. Extracted workflows
follow it; legacy route/model exceptions remain tracked by `DDD-EDA-029`. Model
output and scraped data stay untrusted. Publication, secrets, catalog
administration, and infrastructure changes retain explicit policy and human
authorization boundaries.

PlantUML sources and regeneration instructions are in
[`diagrams/README.md`](diagrams/README.md).
