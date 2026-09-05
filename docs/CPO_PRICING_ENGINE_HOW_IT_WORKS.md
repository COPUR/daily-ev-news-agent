# CPO Pricing Engine - How It Works

Last reviewed: 2026-08-31

## 1) What this service does

The CPO Pricing Engine is a multi-tenant pricing ingestion and comparison service for Turkiye EV charging operators (CPOs).

It does 5 things end-to-end:

1. Selects enabled CPO sources from catalog + UI config.
2. Runs CPO scrapers/parsers in parallel.
3. Persists normalized pricing and policy snapshots into reference-oriented MongoDB collections.
4. Compares latest vs previous snapshots and calculates amount/percent changes.
5. Creates notifications when pricing changes.

This service is exposed under both:

- `/cpo-pricing-engine/...`
- `/api/cpo-pricing-engine/...` (proxy-friendly mirror)

## 2) Core design principles

- High cohesion, low coupling: scraping, aggregation, comparison, notifications are separate stages.
- Kafka-like orchestration: in-memory topic bus + consumer groups + worker concurrency.
- Authority and concurrency: MongoDB transactions, unique indexes, optimistic
  conditions, and runtime leases protect persisted invariants. The in-process
  aggregator mutex is only a local scheduling optimization and is not a source of
  truth across replicas.
- Tenant model: each CPO scraper is a tenant (`tenantId = cpoKey`).
- Catalog aligned: source configs are seeded from EPDK CSV and controlled by enablement config.

## 3) Runtime components

- Route layer: `nodejs/src/routes/cpoPricingEngine.ts`
- Service layer: `nodejs/src/services/cpoPricingEngine/service.ts`
- Repository/persistence: `nodejs/src/services/cpoPricingEngine/repository.ts`
- Source catalog seeding: `nodejs/src/services/cpoPricingEngine/sourceCatalog.ts`
- Pipeline runner: `nodejs/src/services/cpoPricingEngine/pipelineSourcesRunner.ts`
- Tenant orchestrator: `nodejs/src/services/cpoPricingEngine/tenantOrchestrator.ts`
- Event bus: `nodejs/src/services/cpoPricingEngine/eventBus.ts`
- Parser adapters:
  - Canonical: `nodejs/src/services/cpoPricing/solarsarj.ts`, `nodejs/src/services/cpoPricing/zes.ts`
  - Generic fallback: `nodejs/src/services/cpoPricing/generic.ts`

## 4) Source of truth for CPO list

- Current sanitized catalog CSV (EPDK licenses): `nodejs/data/cpo/epdk_licenses_current.csv`
- Enablement controls: `nodejs/config/cpo-scraper-enablement.json`

Data-privacy guardrail:

- Catalog CSV in repo is sanitized for publish-safe use (contact/tax columns removed).
- Re-run sanitization with:
  - `cd nodejs && npm run sanitize:cpo-catalog`

Refresh the catalog from EPDK's official license API with:

```bash
cd nodejs
npm run cpo:catalog:refresh
npm run cpo:catalog:refresh -- --apply
```

The default command is a dry run. `--apply` validates the response and
atomically replaces the sanitized snapshot. Only `ONAYLANDI` licenses are
accepted. Declared row count and license-number uniqueness must match, and tax
number, address, phone, and contact fields never enter the repository.

How seeding works:

1. Active CSV rows with a non-empty, unique license number are parsed into CPO seeds.
   Brand-key collisions between different licenses are deterministically
   disambiguated instead of collapsing two authorities.
2. Enablement file applies default + overrides + aliases.
3. Supported reviewers are merged (canonical + generic fallback).
4. `cpoSourceConfigs` is synced on each service call that reads source config.

Result: every catalog CPO has a source config record, and only enabled ones enter run plans.
EPDK license number is the regulatory authority identity. EPDK-managed records
that disappear from a later active snapshot are retained for audit but disabled
with `license_not_active_in_current_epdk_catalog`; manual sources are unaffected.

## 5) Data model (MongoDB, reference-first)

MongoDB is authoritative. CPO concepts with independent lifecycles are separate
collections linked by indexed stable identifiers; bounded comparison/audit output
is not converted through a relational compatibility adapter.

Collections:

- `cpo_source_configs`: UI-managed source controls (`enabled`, `scraperKey`, `targetUrlHint`, `tenantId`).
- `cpo_registry`: master CPO documents and latest-snapshot/event pointers.
- `cpo_pricing_snapshots`: deduplicated pricing versions by fingerprint.
- `cpo_pricing_products`: normalized product authority per CPO.
- `cpo_pricing_lines`: tariff documents linked to snapshot and product.
- `cpo_policy_snapshots`: deduplicated policy versions by fingerprint.
- `cpo_policy_clauses`: normalized policy clauses (`prereq`, `penalty`, `idle_parking`, etc.).
- `cpo_review_events`: immutable run history with warnings and invariant violations.
- `cpo_price_comparisons`: run-level comparison summary.
- `cpo_comparison_lines`: line-level change details (amount and percent).
- `cpo_notifications`: change alerts created after comparison.

### Product identity

Product key is generated as:

- `productId = CPOidentifier_productname`

Example shape:

- `solarsarj_ac_01`
- `zes_180kwe_kadar`

Each `pricingLine` references `productId`, so result views can render one row per TL/kWh product line.

## 6) Invariants (domain guards)

Validated before strict-mode acceptance:

- `cpoKey`, `cpoName`, `pricingUrl` must be non-empty.
- Each line requires: `categoryName`, `tariffCode`, `connectorLabel`.
- `unitPriceTlPerKwh > 0`
- `currency = TRY`
- `unit = TL/kWh`
- `connectorType in {ac, dc, other}`
- Policy clause text cannot be empty if clause exists.

Strict mode behavior:

- `strictInvariants=true` fails run on invariant errors.
- `strictInvariants=false` persists with `partial` status and violation list.

## 7) Pipeline execution flow

### Step A: Build execution plan

`buildPipelinePlan()` filters by:

- enabled sources (unless explicitly including disabled)
- optional tenantIds
- optional cpoKeys

Plan output includes tenants and source config payload used for run.

### Step B: Apply worker partition assignment (horizontal application scale)

Shard config from env:

- `CPO_ENGINE_INSTANCE_ID`
- `CPO_ENGINE_SHARD_COUNT`
- `CPO_ENGINE_SHARD_INDEX`

Tenants are hashed to worker buckets. Each instance only processes its assigned
slice. The environment variable names retain `SHARD` for compatibility, but this
is application scheduling and does not mean the MongoDB collections are sharded.

### Step C: Acquire pipeline lease (optional)

The atomically claimed MongoDB `runtime_leases` collection prevents the same shard
from running concurrently across replicas. Expired leases have a TTL index.

Controls:

- `CPO_PIPELINE_LOCK_ENABLED`
- `CPO_PIPELINE_LOCK_TTL_MS`
- `CPO_PIPELINE_LOCK_NAME`

### Step D: Run orchestrator (Kafka-like)

Topics and groups:

- `pricing.scrape.requested` -> `scraper-workers`
- `pricing.scrape.completed` -> `aggregator-workers`
- `pricing.scrape.failed` -> `tenant-failure-summary`
- `pricing.aggregation.completed` -> `tenant-summary`
- `pricing.notification.created` -> `tenant-notification-summary`

### Step E: Scrape stage

For each `(tenantId, cpoKey)`:

1. Resolve reviewer.
2. Run canonical parser if available.
3. Otherwise run generic parser using source config URL hint.
4. Produce `review` payload (lines + policy + notes + warnings).

### Step F: Aggregate/persist stage

1. Persist review snapshots (pricing + policy).
2. Upsert normalized products and linked lines.
3. Create review event.
4. Compare latest snapshot vs previous.
5. Persist comparison + comparison lines.
6. Create notifications if any changed lines.

### Step G: Update source outcomes

Each source config receives:

- `lastRunAt`
- `lastRunStatus` (`success`, `partial`, `failed`)
- `lastRunMessage`

## 8) Change metrics

Per changed tariff line:

- `deltaAmountTlPerKwh = new - old`
- `deltaPercent = ((new - old) / old) * 100` when old exists
- `changeType = increase | decrease | added | removed | unchanged`

Comparison summary includes:

- `changedLinesCount`
- `netDeltaTlPerKwh`
- `maxAbsoluteDeltaPercent`
- increase/decrease/add/remove counts

## 9) API guide

Main endpoints:

- `GET /cpo-pricing-engine/source-configs?includeDisabled=true`
- `PUT /cpo-pricing-engine/source-configs/:cpoKey`
- `POST /cpo-pricing-engine/source-configs/:cpoKey/toggle`
- `GET /cpo-pricing-engine/pipeline/sources/plan`
- `POST /cpo-pricing-engine/pipeline/sources/run`
- `GET /cpo-pricing-engine/results/latest`
- `GET /cpo-pricing-engine/cpos/:cpoKey/comparison/latest`
- `GET /cpo-pricing-engine/notifications`
- `POST /cpo-pricing-engine/notifications/:notificationId/ack`
- `GET /cpo-pricing-engine/scaling`

Scheduler APIs:

- `GET /scheduler/jobs`
- `PUT /scheduler/jobs/:jobId`
- `POST /scheduler/jobs/:jobId/run`

## 10) Scheduler behavior

Two scheduler jobs are active:

1. `daily_pipeline`
2. `cpo_sources_hourly` (default cron `0 * * * *`, UTC)

`cpo_sources_hourly` executes `runCpoPipelineFromSourceConfigs()` and can be managed from UI and scheduler APIs.

## 11) Dashboard behavior

Tab: `tab-cpo-sources`

- Shows source rows with enable checkbox per CPO.
- Displays `pricing page / api` target URL (`targetUrlHint`).
- Supports per-row quick enable/disable apply.

Tab: `tab-cpo-pipeline`

- Shows generated plan by tenants/sources.
- Runs pipeline with configurable scraper/aggregator concurrency.
- Shows tenant summary, source summary, raw run payload.
- Includes scheduler job management panel.

Tab: `tab-cpo-results`

- Shows one row per product price line (not one row per CPO).
- Columns include:
  - CPO name/legal name/url
  - Product, category, product description
  - Price TL/kWh
  - Notes/policy summary
  - Status and latest comparison stats
- "Latest Comparison" opens modal detail payload.
- Open notifications table supports acknowledge.

## 12) How to add a new CPO parser

1. Implement parser/reviewer in `nodejs/src/services/cpoPricing/<cpo>.ts`.
2. Register it in the `nodejs/src/services/cpoPricingEngine/` reviewer/parser composition map.
3. Add tests under `nodejs/tests/` for parser behavior and policy extraction.
   Every enabled official source must have exactly one versioned AC/DC/fee
   contract in `tests/fixtures/cpo/officialProfileContracts.v1.json`, unless it
   has a dedicated fixture suite such as ZES or SolarŞarj.
4. Add/adjust enablement entry in `nodejs/config/cpo-scraper-enablement.json`.
5. Re-run pipeline plan and source run from UI/API.

If no canonical parser exists, generic parser still gives a runnable fallback contract.

## 13) Operations and troubleshooting

Health checks:

- `GET /health`
- `GET /health/verbose`
- `GET /cpo-pricing-engine/health`

Common issues:

- Empty source list: check catalog path + enablement file path envs.
- Pipeline skipped: plan may be empty or lease not acquired on current shard.
- UI "Load failed": verify API is up on `http://127.0.0.1:8000` and CORS/proxy path.
- No new notifications: comparison only emits notifications if changed lines exist against a baseline snapshot.

## 14) Test and quality gates

CPO engine focused tests:

- `npm --prefix nodejs run test:tdd:cpo-engine`

Coverage gate target:

- Statements/Functions/Lines >= 95%
- Branch >= 80%

Main CI also runs build, Docker build, and compose smoke checks.
