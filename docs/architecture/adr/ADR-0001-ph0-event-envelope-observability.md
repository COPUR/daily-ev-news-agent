# ADR-0001: PH-0 Canonical Event Envelope and Baseline Observability

## Status
Accepted (Amended by `PLAT-011` on 2026-12-31)

## Date
2026-02-26 (Amended: 2026-12-31)

## Context
The platform needed a shared event contract before domain extraction and event-driven integration.
Without a canonical envelope, each emitter used ad hoc payload shapes and inconsistent metadata.

### Amendment Context (`PLAT-011`)
Under the original ADR-0001 contract, the single `version` field acquired producer-specific meanings across bounded contexts:
- Ingestion (`news.raw.ingested`, `ingestion.completed`), Content (`dedup.run.requested`), Dedup Engine, CPO Pricing, Pipeline Operations, Scraper Improvement, Shorts Publishing, Engagement Analytics, and Self-Optimisation emitted `version` as a **contract schema version**.
- Catalog (`catalog.product.changed`) emitted `version` as the **aggregate revision** (`CatalogProduct.version`, passed via `aggregateVersion`).

Admitting external consumers (such as a separate Go/AWS serverless consumer or read-model projector) onto a single overloaded `version` field risks silently confusing payload contract evolution with aggregate stale-event ordering.

## Decision

### Original Baseline (2026-02-26)
Adopt one canonical envelope for all domain events with required metadata:

- `eventId`
- `idempotencyKey`
- `topic`
- `key`
- `aggregateId`
- `correlationId`
- `version` (deprecated by `PLAT-011` amendment below)
- `occurredAt`
- `payload`

Standardize structured logs with correlation fields and enforce contract usage in emitters.

### Amendment (`PLAT-011`, 2026-12-31): Explicit `schemaVersion` and `aggregateVersion` Separation

1. **Explicit version fields replace ambiguous `version`:**
   - `schemaVersion` (`integer >= 1`, required): identifies the envelope/payload schema contract revision for the topic. It **never** represents an aggregate revision.
   - `aggregateVersion` (`integer >= 1 | null`, explicit): identifies the monotonic aggregate revision when the producer tracks aggregate versions (required for `catalog.product.changed`); `null` for non-aggregate lifecycle/command topics so consumers never confuse a default `1` with an aggregate revision.
2. **Producer/Topic Contract Registry (`nodejs/src/services/eventing/contractRegistry.ts`):**
   - Every active topic is registered with its owning producer, aggregate type, `currentSchemaVersion`, `supportedSchemaVersions`, `aggregateVersionRequired`, and `legacyVersionSemantics` (`"schema_version"` or `"aggregate_version"`):
     - `catalog.product.changed` (`catalog.broker_publisher`): `legacyVersionSemantics = "aggregate_version"`, `schemaVersion = 1`, `aggregateVersionRequired = true`.
     - `news.raw.ingested`, `ingestion.completed` (`pipeline.ingestion`): `legacyVersionSemantics = "schema_version"`, `schemaVersion = 1`, `aggregateVersionRequired = false`.
     - `dedup.run.requested` (`content.application`) and `dedup.*` (`dedup_engine.event_bus`): `legacyVersionSemantics = "schema_version"`, `schemaVersion = 1`.
     - `pricing.*` (`cpo_pricing_engine.event_bus`): `legacyVersionSemantics = "schema_version"`, `schemaVersion = 1`.
     - `pipeline.operation.requested.v1` (`pipeline-operations`), `scraper.improvement.implementation.requested.v1` (`scraper-improvement`), `den.shorts.dispatched.v1` (`shorts-publishing`), `engagement.metrics.ingested.v1` (`engagement-analytics`), `experiment.assigned.v1`, and `experiment.concluded.v1` (`self-optimisation`): `legacyVersionSemantics = "schema_version"`, `schemaVersion = 1`.
     - `scheduler.command.dispatched`, `scheduler.job.completed`, `scheduler.job.skipped`, and `scheduler.job.failed` (`scheduler`): `legacyVersionSemantics = "schema_version"`, `schemaVersion = 1`.
3. **Deterministic legacy translation (fail closed):**
   - `translateLegacyEventEnvelope()` translates legacy ADR-0001 v1 envelopes solely by looking up the registered topic contract—never by guessing.
   - Legacy `catalog.product.changed` with `version: N` translates to `{ schemaVersion: 1, aggregateVersion: N }`.
   - Legacy `schema_version`-semantic topics (e.g., `news.raw.ingested` with `version: 1`) translate to `{ schemaVersion: 1, aggregateVersion: null }`.
   - Unregistered topics (`UNKNOWN_EVENT_TOPIC`), conflicting `version` vs `schemaVersion`/`aggregateVersion` (`AMBIGUOUS_LEGACY_VERSION`), missing required `aggregateVersion` (`INVALID_AGGREGATE_VERSION`), unsupported `schemaVersion` (`INVALID_SCHEMA_VERSION`), prototype-pollution/malformed metadata (`INVALID_ENVELOPE_METADATA`), and deprecated legacy envelopes in `strict` mode (`LEGACY_VERSION_DEPRECATED`) fail closed without writing partial state.
   - Re-translating an already migrated envelope is deterministic and idempotent.
4. **Overlap and deprecation path (Twelve-Factor runtime config):**
   - `EVENT_ENVELOPE_VERSION_MODE=overlap` (default during migration window):
     - Producers emit explicit `schemaVersion` and `aggregateVersion` in MongoDB (`event_outbox`), broker payloads, and broker headers (`schemaVersion`, `aggregateVersion`, `envelopeVersionMode=overlap`) alongside the deprecated `version` overlap alias matching each topic's legacy semantics.
     - Legacy persisted rows and legacy producer payloads translate deterministically via `translateLegacyEventEnvelope`.
   - `EVENT_ENVELOPE_VERSION_MODE=strict` (post-overlap cutover):
     - Wire payloads and broker headers emit `schemaVersion` and `aggregateVersion` only and **omit** the deprecated `version` field (`envelopeVersionMode=strict`).
     - Legacy-only envelopes and envelopes still carrying `version` fail closed with `LEGACY_VERSION_DEPRECATED`.
   - `EVENT_ENVELOPE_DEPRECATION_SUNSET_AT` records the scheduled overlap sunset timestamp (default `2027-06-30T00:00:00.000Z`) evaluated by `resolveEnvelopeOverlapStatus()`.
5. **External consumer admission gate:**
   - Before admitting any new external consumer, `assertExternalConsumerAdmission()` requires explicit `schemaVersion` and `aggregateVersion` support (`supportsExplicitVersions: true`) and registered topic contracts for every subscribed topic.
6. **Compatibility fixtures:**
   - `nodejs/tests/fixtures/eventing/envelopeCompatibilityFixtures.v1.json` locks deterministic legacy translation, overlap compatibility, strict cutover, negative fail-closed rejection, and idempotent re-translation across every registered producer/topic.

## Consequences
- Positive: consistent event contracts across CPO, Dedup, ingestion, catalog, publishing, operations, and scheduler flows.
- Positive: easier traceability and replay safety with explicit idempotency metadata.
- Positive: `schemaVersion` and `aggregateVersion` are unambiguously separated across persistence, outbox dispatch, broker headers, and external consumer boundaries.
- Positive: deterministic legacy translation and `EVENT_ENVELOPE_VERSION_MODE` (`overlap` -> `strict`) allow zero-downtime migration of existing outbox rows and consumers.
- Tradeoff: every new event topic must register its contract descriptor and compatibility fixture before external consumption is permitted.

## Related backlog items
- `DDD-EDA-001`
- `DDD-EDA-005`
- `DDD-EDA-015`
- `PLAT-011`
