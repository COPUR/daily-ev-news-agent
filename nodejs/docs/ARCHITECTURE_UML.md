# Architecture and UML

Last updated: 2026-08-04

This document describes the current Node.js implementation architecture (`src/`) and its runtime operating model.

For field-level lineage and transformation details, see `DATA_JOURNEY.md`.

For the C4 Level 2 container architecture, data ownership, deployment boundaries, and scaling constraints, see `C4_TIER2_APPLICATION.md`.

For step-level use-case and workflow sequences, see `USE_CASE_SEQUENCE_DIAGRAMS.md`.

## 1) System Context

```mermaid
flowchart LR
    User["Operator / Editor"] --> Legacy["Legacy Dashboard (/dashboard/)"]
    User --> SPA["Decoupled SPA (:5173)"]

    SPA --> IdP["Keycloak IdP (OAuth2.1 + PKCE + DPoP)"]
    SPA --> API["Node API (Express + domain routers)"]
    Legacy --> API

    Scheduler["node-cron Scheduler"] --> API
    API --> Ingestion["Ingestion App (RSS/Scrape/X/Grok ports)"]
    API --> Content["Content App (normalize/enrich/invariants)"]
    API --> Publishing["Publishing App (ranking + daily post)"]
    API --> Newsletter["Newsletter App Service"]
    API --> Platform["Platform Admin + Runtime Config/Secrets"]

    API --> Outbox["Event Outbox + DLQ (.runtime/eventing_engine.json)"]
    Outbox --> Broker["Broker Adapter (Kafka/RabbitMQ/mixed)"]
    Broker --> Kafka["Redpanda/Kafka topics"]

    API --> DB["SQLite via Prisma"]
    API --> NewsletterStore["Newsletter NoSQL (.runtime/newsletter_documents.json)"]
    Platform --> RuntimeSecret["RuntimeSecret (encrypted DB records)"]
    Publishing --> LLM["LLM providers (local/OpenAI/HF/xAI/Ollama)"]
    Newsletter --> XApi["X API"]
```

## 2) Runtime Modes

### 2.1 UI/Auth Modes

1. Legacy dashboard mode:
   - `/dashboard/` is active.
   - `OAUTH2_DPOP_ENABLED=false`.
   - Internal auth protects platform endpoints.
2. Decoupled SPA security mode:
   - SPA uses Authorization Code + PKCE + DPoP against Keycloak.
   - API requires `Authorization: DPoP <token>` and `DPoP` proof header on protected routes.
3. Decoupled SPA no-auth local mode:
   - Used only for local development/regression runs.
   - Legacy dashboard can be re-enabled in local operation if needed.

### 2.2 Eventing Modes

1. `EVENT_BROKER_PROVIDER=kafka|rabbitmq|mixed`.
2. Dispatcher gate:
   - `EVENT_OUTBOX_ENABLED=true`
   - `EVENT_OUTBOX_DISPATCHER_ENABLED=true`
3. Strict routing guardrails:
   - `EVENT_BROKER_ROUTING_MODE=policy`
   - `EVENT_BROKER_GUARDRAIL_MODE=strict`

## 3) Domain and Router Decomposition

`src/routes/api.ts` acts as composition root and mounts thin domain routers:

1. `health.ts`
2. `platformAdmin.ts`
3. `sources.ts`
4. `pipeline.ts`
5. `system.ts`
6. `posts.ts`
7. `newsletter.ts`
8. `localLlm.ts`
9. dedicated engine routers (`dedupEngine.ts`, `cpoPricingEngine.ts`)

Business workflows are implemented in application-service boundaries, not in route handlers.

## 4) Pipeline and Event Lifecycle

Primary pipeline execution flow (`runPipeline`):

1. Ingestion (source adapters + source-level signal scoring)
2. Content normalization + enrichment (`signalsJson`, `jargonScore`, `trendPack`, `is2026Trend`)
3. Dedup request emission (`dedup.run.requested`) and dedup persistence
4. Ranking and post generation
5. Newsletter draft upsert and lifecycle transitions

Eventing behavior:

1. Canonical event envelope is persisted to outbox.
2. Dispatcher publishes by policy route mapping.
3. Failed dispatches move to dead-letter collections with replay audit.
4. Idempotency keys guard duplicate processing.

Topic inventory and DDD suitability notes are maintained in:

- `EVENTING_PUBSUB_CATALOG.md`

## 5) Component Diagram

```mermaid
classDiagram
    class Server {
      +bootstrap()
      +shutdown()
    }

    class ApiComposition {
      +mountDomainRouters()
    }

    class IngestionApp {
      +ingestEnabledSources()
    }

    class ContentApp {
      +normalizeAndEnrich()
      +requestDedupRun()
      +assertStatusTransition()
    }

    class PublishingApp {
      +rankAndGenerateDailyPost()
    }

    class NewsletterApp {
      +upsertPipelineDraft()
      +refineVariant()
      +authorizeVariant()
      +postToX()
      +rollback()
    }

    class NewsPublishingApp {
      +approveNewsItem()
      +publishApprovedNews()
      +listPostedNews()
    }

    class XPostRewriteAgent {
      +validateMediaUrl()
      +rewriteTextOrMultimodal()
      +enforceOutputContract()
    }

    class EventOutbox {
      +enqueue()
      +dispatchDue()
      +replayDeadLetters()
    }

    class BrokerAdapter {
      +publishKafka()
      +publishRabbitMq()
    }

    Server --> ApiComposition
    ApiComposition --> IngestionApp
    ApiComposition --> ContentApp
    ApiComposition --> PublishingApp
    ApiComposition --> NewsletterApp
    ApiComposition --> NewsPublishingApp
    NewsPublishingApp --> XPostRewriteAgent
    ContentApp --> EventOutbox
    EventOutbox --> BrokerAdapter
```

## 6) Data Stores

1. Relational core (Prisma + SQLite):
   - Sources, raw items, articles, dedup clusters, daily posts, pipeline runs/logs, and `posted_news` publication ledger.
2. Newsletter document store:
   - `.runtime/newsletter_documents.json`.
3. Eventing operational store:
   - `.runtime/eventing_engine.json` (outbox, dead letters, replay audit).
4. Runtime secret storage:
   - `RuntimeSecret` encrypted DB records.

## 7) API Surface

The route-level inventory is maintained in:

- `API_CATALOGUE.md`

Coverage includes root and `/api` mounts, auth modes, and all active route groups.

## 8) Operational Constraints and Guardrails

1. Secrets:
   - `RUNTIME_SECRETS_MASTER_KEY` must come from shell/secret manager.
   - Secret values are never returned in plaintext APIs.
2. Eventing:
   - Policy mode should be used in CI/release and recommended for local runs.
   - Outbox disabled mode is allowed only for explicit local debug workflows.
3. Content quality:
   - Deterministic dedup remains authoritative; optional AI adjudication is tie-break only.
   - Source-level signal scoring may ignore low-signal items but raw items are retained.
4. Per-news X publishing:
   - Approval is required before agent execution.
   - A document/collection/article dedupe key is reserved before the external side effect.
   - DLP and media SSRF checks fail closed; ambiguous delivery is recorded as `uncertain` and never blindly retried.

## 9) UML and PUML Sources

Mermaid views in this document have PlantUML source companions:

1. `diagrams/architecture-system-context.puml`
2. `diagrams/architecture-system-context.uml`
3. `diagrams/security-auth-flow.puml`
4. `diagrams/security-auth-flow.uml`
5. `diagrams/news-x-publishing.puml`
6. `diagrams/news-x-publishing.uml`
7. `diagrams/c4-system-context.puml`
8. `diagrams/c4-container.puml`
9. `diagrams/c4-deployment.puml`
10. `diagrams/c4-dynamic-pipeline.puml`
11. `diagrams/sequence-*.puml`
12. `diagrams/rendered/Sequence*.svg`
