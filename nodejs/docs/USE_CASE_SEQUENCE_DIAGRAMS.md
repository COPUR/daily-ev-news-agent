# Use Case and Workflow Sequence Diagrams

Last updated: 2026-08-04

## 1. Purpose

This catalogue provides step-level PlantUML sequence diagrams for every workflow in `UAT_WORKFLOWS.md`. Related workflows share a diagram when they use the same participants and transaction boundary.

Each diagram includes the main success path plus relevant authorization, validation, provider, persistence, retry, idempotency, or rollback branches. PUML files are authoritative; SVG files are rendered documentation artifacts.

## 2. Coverage Map

| Sequence | Workflows | Use cases | Source | Rendered SVG |
|---|---|---|---|---|
| Application bootstrap | WF-01, WF-02, WF-03 | Platform operation | `diagrams/sequence-wf01-03-bootstrap.puml` | `diagrams/rendered/SequenceBootstrap.svg` |
| Health and observability | WF-04, WF-10 | UC3 | `diagrams/sequence-wf04-10-health-observability.puml` | `diagrams/rendered/SequenceHealthObservability.svg` |
| Source management and preview | WF-05, WF-06 | UC1 | `diagrams/sequence-wf05-06-source-management.puml` | `diagrams/rendered/SequenceSourceManagement.svg` |
| Pipeline execution | WF-07, WF-08, WF-09 | UC2, UC8 | `diagrams/sequence-wf07-09-pipeline-execution.puml` | `diagrams/rendered/SequencePipelineExecution.svg` |
| Article and cluster review | WF-11 | UC3 | `diagrams/sequence-wf11-article-review.puml` | `diagrams/rendered/SequenceArticleReview.svg` |
| Newsletter authoring | WF-12, WF-13, WF-14 | UC4 | `diagrams/sequence-wf12-14-newsletter-authoring.puml` | `diagrams/rendered/SequenceNewsletterAuthoring.svg` |
| Newsletter authorization/publication | WF-15, WF-16 | UC5, UC6 | `diagrams/sequence-wf15-16-newsletter-publication.puml` | `diagrams/rendered/SequenceNewsletterPublication.svg` |
| Per-news publication | WF-16A | UC6A | `diagrams/sequence-wf16a-per-news-publication.puml` | `diagrams/rendered/SequencePerNewsPublication.svg` |
| Manual lifecycle and rollback | WF-17 | UC7 | `diagrams/sequence-wf17-lifecycle-recovery.puml` | `diagrams/rendered/SequenceLifecycleRecovery.svg` |
| Runtime administration | WF-18 | Platform administration | `diagrams/sequence-wf18-runtime-administration.puml` | `diagrams/rendered/SequenceRuntimeAdministration.svg` |
| Local LLM workflow | WF-19 | Operator tooling | `diagrams/sequence-wf19-local-llm.puml` | `diagrams/rendered/SequenceLocalLlm.svg` |
| CI, release, deploy, and rollback | WF-20, WF-21, WF-22, WF-23 | Delivery operation | `diagrams/sequence-wf20-23-delivery-operations.puml` | `diagrams/rendered/SequenceDeliveryOperations.svg` |

Coverage result: all 24 workflow identifiers (`WF-01` through `WF-23`, including `WF-16A`) and all nine architecture use-case identifiers are represented.

## 3. Workflow Sequences

### 3.1 Application Bootstrap

Steps covered:

1. Select non-Docker, Compose, or cluster profile.
2. Install/build dependencies and prepare persistence.
3. Start the API, LLM, scheduler, and outbox dispatcher roles.
4. Verify readiness and fail closed on unhealthy dependencies.

Source: `diagrams/sequence-wf01-03-bootstrap.puml`

![WF-01 to WF-03 application bootstrap](diagrams/rendered/SequenceBootstrap.svg)

### 3.2 Health and Observability

Steps covered:

1. Check unauthenticated liveness.
2. Run bounded persistence and integration probes.
3. Authenticate protected metrics/log requests.
4. Return redacted metrics, warnings, errors, and recovery counters.

Source: `diagrams/sequence-wf04-10-health-observability.puml`

![WF-04 and WF-10 health and observability](diagrams/rendered/SequenceHealthObservability.svg)

### 3.3 Source Management and Preview

Steps covered:

1. Read redacted source state.
2. Validate and persist create/update/toggle commands.
3. Reject secret-like source configuration before persistence.
4. Execute bounded connector preview and taxonomy scoring without ingesting preview data.

Source: `diagrams/sequence-wf05-06-source-management.puml`

![WF-05 and WF-06 source management](diagrams/rendered/SequenceSourceManagement.svg)

### 3.4 Pipeline Execution

Steps covered:

1. Enter through synchronous API, asynchronous API, or scheduler.
2. Persist the run and every raw item, including low-signal items.
3. Normalize, enrich, deduplicate, rank, and generate the cited daily post.
4. Upsert the newsletter draft and enqueue canonical events.
5. Dispatch with broker retry/DLQ while exposing run status and logs.

Source: `diagrams/sequence-wf07-09-pipeline-execution.puml`

![WF-07 to WF-09 pipeline execution](diagrams/rendered/SequencePipelineExecution.svg)

### 3.5 Article and Cluster Review

Steps covered:

1. Filter and page articles by trend and editorial fields.
2. Load complete article lineage and cluster membership.
3. Optionally re-run extraction/enrichment.
4. enforce status-transition invariants before persistence.

Source: `diagrams/sequence-wf11-article-review.puml`

![WF-11 article and cluster review](diagrams/rendered/SequenceArticleReview.svg)

### 3.6 Newsletter Authoring

Steps covered:

1. Read documents, variants, versions, and audit history.
2. Save draft edits after state/citation validation.
3. Build and evaluate a guarded refinement prompt.
4. Validate provider output and persist a preauthorization variant/version.

Source: `diagrams/sequence-wf12-14-newsletter-authoring.puml`

![WF-12 to WF-14 newsletter authoring](diagrams/rendered/SequenceNewsletterAuthoring.svg)

### 3.7 Newsletter Authorization and Publication

Steps covered:

1. Validate preauthorization state and citation coverage.
2. Persist variant authorization and source due timestamps.
3. Validate publication readiness before the X side effect.
4. Create and verify the post, or preserve a safe authorized state on failure.

Source: `diagrams/sequence-wf15-16-newsletter-publication.puml`

![WF-15 and WF-16 newsletter publication](diagrams/rendered/SequenceNewsletterPublication.svg)

### 3.8 Per-News Publication

Steps covered:

1. Persist item-level editorial approval.
2. Check the deterministic publication dedupe key.
3. Apply media, SSRF, prompt, output, DLP, length, and source-link guardrails.
4. Reserve the `posted_news` ledger record before calling X.
5. Finalize `posted`, `failed`, or `uncertain` and block ambiguous retries.

Source: `diagrams/sequence-wf16a-per-news-publication.puml`

![WF-16A per-news publication](diagrams/rendered/SequencePerNewsPublication.svg)

### 3.9 Manual Lifecycle and Rollback

Steps covered:

1. Select manual-posted, delete, or rollback action.
2. Validate lifecycle transition or snapshot compatibility.
3. Persist the new state/version and append an audit entry.
4. Leave the document unchanged when validation fails.

Source: `diagrams/sequence-wf17-lifecycle-recovery.puml`

![WF-17 lifecycle and rollback](diagrams/rendered/SequenceLifecycleRecovery.svg)

### 3.10 Runtime Administration

Steps covered:

1. Apply OAuth/DPoP and internal platform authorization.
2. Return non-secret configuration and masked secret metadata.
3. Validate non-secret runtime changes before applying them.
4. Encrypt allowed secrets using an externally supplied master key.
5. Persist only encrypted values and remove legacy plaintext entries.

Source: `diagrams/sequence-wf18-runtime-administration.puml`

![WF-18 runtime administration](diagrams/rendered/SequenceRuntimeAdministration.svg)

### 3.11 Local LLM Prompt and Session

Steps covered:

1. Enter through a one-shot prompt or stateful session message.
2. Reject unsafe prompts before any provider call.
3. Execute the bounded provider strategy cascade.
4. Validate output and persist redacted run/session state.
5. Compact state when the configured context horizon is exceeded.

Source: `diagrams/sequence-wf19-local-llm.puml`

![WF-19 local LLM workflow](diagrams/rendered/SequenceLocalLlm.svg)

### 3.12 CI, Release, Deployment, and Rollback

Steps covered:

1. Run repository, security, migration, architecture, test, build, and UAT gates.
2. Validate eventing and Compose smoke profiles.
3. Publish multi-architecture images with provenance and SBOM.
4. Back up state, deploy an approved image digest, and verify health.
5. Roll back image/data when deployment acceptance fails.

Source: `diagrams/sequence-wf20-23-delivery-operations.puml`

![WF-20 to WF-23 delivery operations](diagrams/rendered/SequenceDeliveryOperations.svg)

## 4. Rendering and Validation

From the repository root:

```bash
plantuml -checkonly nodejs/docs/diagrams/sequence-*.puml
cd nodejs/docs/diagrams
plantuml -tsvg -o rendered sequence-*.puml
```

Rendering uses the local PlantUML installation and does not fetch remote includes.

