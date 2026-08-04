# C4 Tier 2 Application Architecture

Last updated: 2026-08-04

## 1. Purpose and Scope

This document describes the deployable containers, trust boundaries, data ownership, and runtime relationships of the Daily EV News Agent. It is the C4 Level 2 (Container) view of the application and is intended for engineering, security, operations, and architecture review.

The documented implementation includes:

- the decoupled browser SPA;
- the Node.js API and in-process scheduler/worker;
- the legacy static dashboard hosted by the API;
- application-owned SQLite and JSON persistence;
- Redpanda/Kafka event publication;
- Keycloak-based OAuth 2.1, OIDC, PKCE, and DPoP authentication;
- news source, LLM, search, and X integrations.

The C4 diagrams are maintained under `docs/diagrams/`:

1. `c4-system-context.puml` - C4 Level 1 system context.
2. `c4-container.puml` - C4 Level 2 application container view.
3. `c4-deployment.puml` - local/container deployment view.
4. `c4-dynamic-pipeline.puml` - principal ingestion-to-publication runtime flow.

Step-level use-case sequences are maintained separately in `USE_CASE_SEQUENCE_DIAGRAMS.md`.

## 2. Architecture Summary

Daily EV News Agent is a modular monolith with a separately deployable SPA and identity provider. Domain modules are separated in code, but ingestion, enrichment, deduplication, ranking, newsletter workflow, X publishing, scheduling, and outbox dispatch execute in one Node.js process.

The authoritative content and operational records are stored in SQLite through Prisma. Newsletter documents and eventing operational state are currently stored in separate local JSON files. Redpanda/Kafka is not in the critical path of the main pipeline transaction: event publication can retry after broker recovery.

## 3. Actors and External Systems

| Element | Type | Responsibility |
|---|---|---|
| Editor / Operator | Person | Reviews articles, edits newsletters, approves content, and initiates publishing. |
| Platform Administrator | Person | Manages source configuration, runtime policy, credentials, health, and recovery. |
| Automation | External actor | Triggers pipeline or administrative API operations through controlled scripts and schedules. |
| Keycloak | External system | Authenticates SPA users and issues DPoP-bound OAuth access tokens. |
| News providers | External systems | Supply RSS, HTML pages, X records, and Grok-discovered links. |
| LLM providers | External systems | Provide guarded generation, refinement, and optional dedup adjudication. |
| Serper | External system | Provides optional related-link discovery. |
| X API | External system | Supplies source records and accepts/verifies approved X posts. |

## 4. Container Inventory

| Container | Technology | Deployment unit | Responsibility | Scaling model |
|---|---|---|---|---|
| Decoupled SPA | TypeScript, Vite, browser APIs, JOSE | Static browser application served by the UI service | Login/registration redirect, PKCE and DPoP key handling, token lifecycle, protected API calls. | Horizontally scalable as immutable static assets. |
| Legacy Dashboard | HTML, CSS, JavaScript | Static assets bundled in the Node image | Local/legacy operator workflows against the API. | Scales with API replicas; intended for controlled/local use. |
| Node API and Worker | Node.js 24, Express 5, TypeScript | One application container/process | REST API, scheduler, pipeline orchestration, domain services, LLM gateway, X publishing, health, and event dispatch. | Stateless HTTP work can scale only after scheduler, SQLite, local files, leases, and dispatcher ownership are externalized. |
| Relational Store | SQLite, Prisma 7, better-sqlite3 adapter | Application-mounted persistent file | Sources, raw items, articles, clusters, posts, runs/logs, publication ledger, auth sessions, encrypted runtime secrets. | Single-writer local authority; not a horizontally shared database. |
| Newsletter Document Store | JSON file | Application-mounted `.runtime` volume | Newsletter collections, language variants, versions, and audit history. | Single-writer local store; requires externalization for multiple replicas. |
| Eventing State Store | JSON file | Application-mounted `.runtime` volume | Outbox events, claims, retries, dead letters, replay audit, and dispatcher offsets. | Single-writer local store; claims are not coordinated across independent volumes. |
| Event Broker | Redpanda/Kafka API | Broker container | Durable topic publication and replay for integration-safe and internal workflow events. | Broker partitions support scale; local profile runs one node. |

Keycloak and its PostgreSQL database are supporting platform systems rather than application-owned business containers.

## 5. Container Responsibilities and Boundaries

### 5.1 Decoupled SPA

- Uses Authorization Code with PKCE against Keycloak.
- Generates a browser DPoP key pair and sends `Authorization: DPoP <token>` plus a per-request `DPoP` proof.
- Owns access-token refresh, nonce handling, expiry checks, logout, and callback state.
- Does not receive database credentials or provider secrets.
- Calls the Node API through `VITE_API_BASE_URL`.

### 5.2 Node API and Worker

- Exposes API routes at root and `/api` for compatibility.
- Validates OAuth access tokens, DPoP proof binding, scope, replay, method, and target URI when security is enabled.
- Hosts the legacy dashboard when `SERVE_DASHBOARD_STATIC=true`.
- Runs the scheduler and pipeline in process.
- Implements ingestion, taxonomy signal scoring, normalization, enrichment, deduplication, ranking, newsletter composition, and per-news X publishing.
- Applies LLM prompt/output policy, secret redaction, media URL validation, and deterministic business guardrails.
- Persists event records before asynchronous broker publication, with retry and dead-letter handling.

### 5.3 Persistence

SQLite is authoritative for relational application data. Runtime secrets are encrypted records inside SQLite; their master key must come from the process environment or an external secret manager.

The newsletter and eventing JSON stores are application-managed persistence, not caches. Losing either file loses authoritative workflow or recovery state. Both must therefore be included in backup and restore procedures.

## 6. Principal Interfaces

| From | To | Protocol | Contract / Purpose |
|---|---|---|---|
| SPA | Keycloak | HTTPS, OIDC/OAuth 2.1 | Discovery, authorization code, PKCE token exchange, refresh, logout. |
| SPA | Node API | HTTPS, JSON, OAuth DPoP | Editorial, source, pipeline, publishing, and administration APIs. |
| Legacy Dashboard | Node API | HTTP(S), JSON | Same-origin operator API calls in legacy/local mode. |
| Automation | Node API | HTTP(S), JSON | Controlled pipeline and operations endpoints. |
| Node API | SQLite | Local file I/O through Prisma | Authoritative relational reads and writes. |
| Node API | JSON stores | Atomic file replacement and process coordination | Newsletter and eventing state. |
| Outbox dispatcher | Redpanda | Kafka protocol | Keyed canonical event envelopes. |
| Node API | External sources | HTTPS, RSS/XML/HTML/JSON | News acquisition and page extraction. |
| Node API | LLM providers | HTTPS, provider JSON APIs | Guarded generation, refinement, and optional adjudication. |
| Node API | X API | HTTPS, OAuth credentials | Read, create post, and verify publication. |

The route-level contract is maintained in `API_CATALOGUE.md`; event names and partition keys are maintained in `EVENTING_PUBSUB_CATALOG.md`.

## 7. Data Ownership and Consistency

| Data set | Authority | Consistency boundary | Recovery requirement |
|---|---|---|---|
| Sources, raw news, articles, ranking, publication ledger | SQLite | Prisma transaction within one application process | SQLite backup plus migration compatibility. |
| Newsletter documents, versions, audit | Newsletter JSON store | Store-level serialized write | File backup and integrity validation. |
| Pending events, retries, DLQ, offsets | Eventing JSON store | Store-level serialized write | File backup and dispatcher replay. |
| OAuth identities and realm configuration | Keycloak/PostgreSQL | Keycloak transaction | Keycloak database backup and realm export. |
| Kafka records | Redpanda | Topic/partition append | Broker retention, replication, and consumer offset policy. |

Correctness invariants:

1. Raw items are retained even when signal scoring marks them low-signal.
2. Deterministic deduplication remains authoritative; AI adjudication is a bounded tie-breaker.
3. Each approved article reserves a unique `posted_news` dedupe key before calling X.
4. Secret values are not returned by configuration APIs or written into source configuration.
5. DPoP proof replay identifiers are rejected during their configured TTL.

### 7.1 Current outbox guarantee

Kafka is outside the critical path: a broker outage does not need to roll back the main application operation, and the dispatcher retries persisted pending events. Delivery is at-least-once at the broker boundary, so consumers must be idempotent.

The current eventing outbox is stored in `.runtime/eventing_engine.json`, separately from SQLite business mutations. Therefore it does **not** provide a strict atomic transactional outbox with the SQLite update. A process failure between the business commit and JSON enqueue can still lose the corresponding event. Debezium and Kafka Connect are not deployed in the current Compose topology.

Required evolution for strict atomicity:

1. Move outbox rows into the same transactional database as the aggregate mutation.
2. Commit business state and outbox event in one local database transaction.
3. Capture committed outbox rows with Debezium/Kafka Connect or dispatch them with a database-backed claim protocol.
4. Apply a versioned anti-corruption transform before events reach integration topics.
5. Add consumer inbox/idempotency claims for business-effect deduplication.

## 8. Security and Privacy

Trust boundaries:

1. Browser boundary: SPA code and DPoP private key execute in the user agent.
2. API boundary: all protected requests are authenticated and authorized before domain routing.
3. Runtime-secret boundary: encrypted secret records are decrypted only in the Node process; the master key is not persisted by the application.
4. External-provider boundary: outbound payloads pass policy, secret, and content guardrails.
5. Messaging boundary: only canonical envelopes should be published; raw database rows and credentials are forbidden.

Primary controls:

- OAuth 2.1 Authorization Code + PKCE and sender-constrained DPoP access tokens.
- Keycloak realm roles/scopes and API policy enforcement.
- DPoP `htu`, `htm`, `iat`, `jti`, `ath`, and key-thumbprint validation.
- Runtime secret encryption, masking, log redaction, and no-store responses.
- Prompt and output policy checks for secret-like literals.
- SSRF defenses for remote media retrieval.
- Approval and idempotency gates before X publication.

Detailed controls are documented in `SECURITY_RBAC_TOKEN_MANAGEMENT.md` and `SECURITY_ARCHITECTURE_UML.md`.

## 9. Availability, Scaling, and Failure Behavior

| Failure | Current behavior | Operational action |
|---|---|---|
| Redpanda unavailable | Business API can continue; outbox dispatcher retains/retries pending events. | Restore broker, inspect outbox/DLQ, replay safely. |
| LLM provider unavailable | Provider cascade or deterministic fallback where supported; some refinement actions fail closed. | Inspect provider health and retry approved operation. |
| Source unavailable | Source warning/error is recorded; remaining sources continue. | Inspect source health and next polling run. |
| X create times out ambiguously | Publication is marked uncertain rather than blindly retried. | Reconcile against X before retry. |
| SQLite unavailable/corrupt | Authoritative operations stop. | Restore validated backup; run integrity and migration checks. |
| Newsletter JSON unavailable | Newsletter workflow stops; relational pipeline records remain. | Restore document store and reconcile by lineage IDs. |
| Eventing JSON unavailable | Event publication/replay state is unavailable. | Restore event store; reconcile business records to emitted events. |
| Keycloak unavailable | Existing unexpired tokens may validate through cached JWKS behavior; new login/refresh fails. | Restore IdP before token expiry forces reauthentication. |

Horizontal scaling constraints:

- SQLite and local JSON files cannot be safely shared by arbitrary replicas.
- Scheduler and dispatcher leader ownership must be externalized or coordinated by a shared lease.
- DPoP replay state is currently process-local and must move to a shared bounded store for multiple API replicas.
- Static SPA assets and stateless read-only endpoints can scale independently once these stateful constraints are removed.

## 10. Deployment Profiles

### 10.1 Local no-auth profile

- Node API on port `8000`.
- SPA on port `5173` with `VITE_AUTH_DISABLED=true` when explicitly selected.
- Optional local LLM mock on port `8081`.
- Intended only for local development and regression testing.

### 10.2 Local secured profile

- SPA on `5173`.
- Node API on `8000` with OAuth DPoP enabled.
- Keycloak on `8080` with PostgreSQL persistence.
- Redpanda on `9092` when event dispatch is enabled.

### 10.3 Production direction

- Serve immutable SPA assets behind TLS/CDN or a hardened web tier.
- Run the API behind a TLS ingress and disable legacy/no-auth modes.
- Use a managed relational database and database-backed transactional outbox.
- Run a replicated broker and external secret manager.
- Centralize logs, metrics, traces, DPoP replay state, and scheduler/dispatcher leadership.

## 11. Observability and Operations

- `/health` provides liveness.
- `/health/verbose` provides dependency and integration diagnostics.
- `PipelineRun` and `PipelineLog` provide workflow counters, durations, accepted/rejected signals, warnings, and errors.
- Eventing state records dispatch attempts, dead letters, replay audits, and offsets.
- Newsletter versions and audit entries provide editorial traceability.
- `posted_news` provides one-record-per-approved-news publication traceability.

Operational procedures are maintained in `RUNTIME_OPERATIONS.md` and `DEPLOYMENT_GUIDE.md`.

## 12. Architecture Decisions and Known Gaps

| Decision / gap | Current position | Required trigger or exit criterion |
|---|---|---|
| Modular monolith | Retained for transactional simplicity and development velocity. | Split only when independent scaling/ownership is measured and contracts are stable. |
| SQLite authority | Suitable for single-node local operation. | Replace before horizontally scaling write workloads. |
| File-backed newsletter store | Current workflow authority. | Externalize before multiple writers or HA deployment. |
| File-backed outbox | Broker outage tolerance, but not atomic with SQLite. | Replace with transactional DB outbox before claiming strict event atomicity. |
| In-process scheduler/dispatcher | Simple single-node operation. | Add leader election or separate workers before replicas. |
| Process-local DPoP replay cache | Valid for one API process. | Use shared replay state before multiple API replicas. |
| Direct external APIs | Guarded with timeouts/fallbacks. | Add provider-specific circuit breakers when production load warrants it. |

## 13. Diagram Rendering

The C4 files use PlantUML's bundled C4 standard library, so rendering does not require downloading unpinned remote includes.

From the repository root:

```bash
plantuml -checkonly nodejs/docs/diagrams/c4-*.puml
plantuml -tsvg nodejs/docs/diagrams/c4-*.puml
```

Generated images are documentation artifacts and should be committed only when the repository adopts rendered-diagram versioning.
