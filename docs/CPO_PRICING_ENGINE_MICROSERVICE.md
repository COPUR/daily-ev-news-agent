# CPO Pricing Engine Bounded-Context Module

Last reviewed: 2026-08-31

Detailed implementation walk-through:
[CPO Pricing Engine - How It Works](CPO_PRICING_ENGINE_HOW_IT_WORKS.md).

## 1) Goal
Maintain a general-purpose CPO pricing module inside the Node modular monolith
that can be extracted only after the shared service-extraction gates pass. It:
- runs per-CPO pricing scrapers/parsers,
- persists policy and pricing as separate MongoDB collections per CPO,
- keeps shared authority in reference-oriented MongoDB collections,
- supports latest + history + batch review APIs.

## 2) Generalist Service Approach
The service is designed as a reusable engine, not a single-CPO script:
- `Scraper adapters`: each CPO parser is an adapter (`solarsarj`, `zes`, ...).
- `Generic scraper adapter`: all catalog CPO keys get a generic parser fallback, so every CPO has a runnable scraper contract.
- `Engine orchestration`: one service runs review, invariant checks, and persistence.
- `Snapshot dedupe`: identical pricing/policy content is deduplicated by fingerprints.
- `Event-based history`: every review run creates a review event linked to snapshot IDs.
- `Comparison stage`: each run compares previous vs current pricing lines and computes amount/percent deltas.
- `Notification stage`: if any price line changed, a notification is created right after comparison.
- `Failure isolation`: batch runs continue even if one CPO parser fails.

## 2.1) Kafka-like Engine Topology
Low-coupling, high-cohesion orchestration uses a topic-based application bus and consumer groups:
- Topic `pricing.scrape.requested` -> consumer group `scraper-workers` (parallel workers per tenant/CPO)
- Topic `pricing.scrape.completed` -> consumer group `aggregator-workers` (parallel ingest with SSoT commit lock)
- Topic `pricing.scrape.failed` -> consumer group `tenant-failure-summary`
- Topic `pricing.aggregation.completed` -> consumer group `tenant-summary`
- Topic `pricing.notification.created` -> consumer group `tenant-notification-summary`

This mirrors Kafka semantics:
- publish/subscribe by topic
- consumer groups
- configurable concurrency
- asynchronous event fan-out

Single-source-of-truth guarantee:
- scraper work may run in parallel, but each CPO persistence unit commits its
  snapshots, lines, review, comparison, notification, and required outbox state
  through a bounded MongoDB transaction;
- a MongoDB-backed runtime lease prevents two replicas from executing the same
  configured worker partition concurrently;
- `CPO_ENGINE_SHARD_COUNT` describes application worker partitions, not MongoDB
  storage sharding.

## 2.2) Catalog + Enablement Alignment
Source configs are now seeded from an EPDK catalog CSV and an explicit enablement file:
- Catalog CSV: `nodejs/data/cpo/epdk_licenses_current.csv` (180 active licenses,
  verified against the official EPDK API on 2026-08-27)
- Enablement file: `nodejs/config/cpo-scraper-enablement.json`

Guardrail note:
- Catalog CSV committed in repo is sanitized for publish-safe use.
- Sanitization command: `cd nodejs && npm run sanitize:cpo-catalog`

Runtime behavior:
- All catalog CPOs are projected into `cpo_source_configs`.
- EPDK license number is retained as the regulatory identity. A later active
  snapshot disables missing EPDK-managed records without deleting audit history.
- `tenantId` is enforced as `tenantId = cpoKey` (each scraper is a tenant).
- Only CPO keys in enablement list and with implemented scraper adapters are enabled by default.
- UI toggles can still override enabled/disabled state after initial seed.
- Reviewer registry now resolves:
  - canonical scrapers (`solarsarj`, `zes`, ...),
  - plus generic catalog scrapers for every remaining CPO key.

## 3) MongoDB schema (reference-first)

Shared entities are stored once in linked collections to avoid update anomalies.
The references below are application-enforced and indexed; MongoDB does not
provide foreign-key constraints, so `npm run mongo:reconcile` verifies the
critical edges.

### Collections
1. `cpo_registry`
- Identity: `cpoKey`
- Purpose: master CPO record and pointers to latest snapshots/events.

2. `cpo_pricing_snapshots`
- Identity: `id`
- Reference: `cpoKey -> cpo_registry.cpoKey`
- Purpose: deduplicated pricing versions per CPO.

3. `cpo_pricing_lines`
- Identity: `id`
- Reference: `pricingSnapshotId -> cpo_pricing_snapshots.id`
- Reference: `cpoKey -> cpo_registry.cpoKey`
- Purpose: normalized AC/DC/HPC tariff lines.

4. `cpo_policy_snapshots`
- Identity: `id`
- Reference: `cpoKey -> cpo_registry.cpoKey`
- Purpose: deduplicated policy versions per CPO.

5. `cpo_policy_clauses`
- Identity: `id`
- Reference: `policySnapshotId -> cpo_policy_snapshots.id`
- Reference: `cpoKey -> cpo_registry.cpoKey`
- Purpose: policy clause records (`prereq`, `penalty`, `guest_pricing`, etc.).

6. `cpo_review_events`
- Identity: `id`
- Reference: `cpoKey -> cpo_registry.cpoKey`
- Reference: `pricingSnapshotId -> cpo_pricing_snapshots.id`
- Reference: `policySnapshotId -> cpo_policy_snapshots.id`
- Purpose: immutable run history with notes/warnings/invariant violations.

7. `cpo_price_comparisons`
- Identity: `id`
- Reference: `reviewEventId -> cpo_review_events.id`
- Reference: `fromPricingSnapshotId -> cpo_pricing_snapshots.id`
- Reference: `toPricingSnapshotId -> cpo_pricing_snapshots.id`
- Purpose: summary comparison for each run (changed lines, net delta, max percent change).

8. `cpo_comparison_lines`
- Identity: `id`
- Reference: `comparisonId -> cpo_price_comparisons.id`
- Purpose: line-level deltas with `deltaAmountTlPerKwh` and `deltaPercent`.

9. `cpo_notifications`
- Identity: `id`
- Reference: `comparisonId -> cpo_price_comparisons.id`
- Reference: `reviewEventId -> cpo_review_events.id`
- Purpose: generated alerts for detected pricing changes.

## 4) DDD and Invariants
Core value objects:
- `CpoTariffLine`
- `CpoPolicyClause`
- `CpoPolicy`
- `CpoPricingReviewResult`

Invariant checks:
- `cpoKey`, `cpoName`, `pricingUrl` must be non-empty.
- `unitPriceTlPerKwh > 0`
- `currency = TRY`
- `unit = TL/kWh`
- `connectorType in {ac, dc, other}`
- policy clause text must not be empty when clause exists.

## 5) API Endpoints
Mounted under `/cpo-pricing-engine`:
- `GET /health`
- `GET /schema`
- `GET /cpos`
- `GET /cpos/:cpoKey/latest`
- `GET /cpos/:cpoKey/history?limit=20`
- `GET /cpos/:cpoKey/comparison/latest`
- `GET /notifications?cpoKey=<key>&includeAcknowledged=true|false`
- `POST /notifications/:notificationId/ack`
- `POST /cpos/:cpoKey/review`
- `POST /review/batch`
- `POST /pipeline/tenants/run`

## 6) Change Metrics Produced
For each tariff line change:
- `deltaAmountTlPerKwh = newPrice - oldPrice`
- `deltaPercent = (deltaAmountTlPerKwh / oldPrice) * 100` when old price exists
- `changeType = increase | decrease | added | removed | unchanged`

Notification is generated when at least one line has a non-zero change (`increase|decrease|added|removed`) and there is a previous baseline snapshot.

## 6.1) Tenant Parallel Run Contract (`/pipeline/tenants/run`)
Request:
- `tenants: [{ tenantId, cpoKeys[] }]`
- `scraperConcurrency`
- `aggregatorConcurrency`
- `strictInvariants`
- `timeoutMs`

Response includes:
- total requested/scraped/persisted/failed
- total changed lines and net delta
- max absolute percent change
- per-tenant summary for operational monitoring

## 7) Storage Config
- MongoDB authority: `MONGODB_URI`
- Replica-set enforcement: `MONGODB_REQUIRE_REPLICA_SET=true`

Critical CPO history and line queries are covered by compound indexes such as
`(cpoKey, createdAt, id)`, `(comparisonId, id)`, and
`(pricingSnapshotId, productId, id)`. Run `npm run mongo:query-plans` after query
or index changes. MongoDB storage sharding remains deferred until the measured
distribution gates pass.

## 8) Professional Backlog (Engine Track)
| ID | Priority | Area | Task | Status |
|---|---|---|---|---|
| CPE-001 | P0 | Domain | Normalize pricing/policy into reference-oriented MongoDB collections | ✅ Done |
| CPE-002 | P0 | Service | Add engine service with single + batch review orchestration | ✅ Done |
| CPE-003 | P0 | API | Publish bounded-context routes for review/latest/history/schema | ✅ Done |
| CPE-004 | P0 | Quality | Add invariant validation and persist violations per event | ✅ Done |
| CPE-005 | P0 | Comparison | Add line-level amount/% delta engine and persist comparisons | ✅ Done |
| CPE-006 | P0 | Notification | Add post-pipeline change notifications and acknowledgement flow | ✅ Done |
| CPE-007 | P0 | Orchestration | Add Kafka-like tenant/scraper/aggregator event orchestration with parallel workers | ✅ Done |
| CPE-008 | P1 | Coverage | Add parser onboarding contract for new CPO adapters | 🔄 Next |
| CPE-009 | P1 | Scheduler | Run the enabled-source batch hourly through the guarded scheduler | ✅ Done |
| CPE-012 | P1 | Retry | Add measured source-specific retry/backoff policy without bypassing deterministic failures | 🔄 Next |
| CPE-010 | P1 | Alerting | Add anomaly detection on sudden pricing/policy changes | 🔄 Next |
| CPE-011 | P2 | Scale | Make MongoDB the authoritative reference-oriented store | ✅ Done |

## 9) TDD Coverage Gate
Command:
- `npm run test:tdd:cpo-engine`

Current gate:
- line/statements/functions >= 95%
- branch >= 80%
