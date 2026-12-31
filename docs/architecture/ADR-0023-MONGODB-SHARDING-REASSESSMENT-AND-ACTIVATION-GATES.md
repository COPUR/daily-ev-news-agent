# ADR-0023: MongoDB Sharding Reassessment, Activation Gates, and Operational Governance (PLAT-004)

- **Status:** Proposed (awaiting human owner and BDAT architect sign-off on head SHA; sharding remains **deferred** on replica set `rs0`)
- **Date:** 2026-12-31
- **Card / Backlog:** `DEN-21` / `PLAT-004`
- **Scope:** Authoritative MongoDB 8 persistence boundary (`daily_ev_news_agent`, 57 classified collections in `nodejs/src/infrastructure/mongodb/distributionPolicy.ts`)

---

## 1. Context

`ADR-0010` established MongoDB 8 as the single authoritative persistence store on a transactional replica set (`rs0`), with Redis, Elasticsearch, Kafka, and RabbitMQ kept strictly as derived projections or delivery paths. `mongoDistributionPolicy` classifies all **57** authoritative collections into three non-overlapping categories:

- **27 unsharded (`bounded-global-authorities`)**: small reference, authentication, passkey, vault, lease, offset, and migration authorities that require single-copy consistency and must remain unsharded.
- **13 retention-first (`retention-before-distribution`)**: operational logs and audit ledgers (`dedup_runs`, `pipeline_logs`, `pipeline_operation_audit`, `ai_harness_runs`, `event_dead_letters`, `vault_audit_logs`, etc.) that must apply `REL-005` retention and archival before any sharding analysis.
- **17 deferred candidates (`deferred-candidate`)**:
  - Content (4): `raw_items`, `articles`, `dedup_clusters`, `posted_news`
  - Catalog (3): `catalog_products`, `catalog_import_jobs`, `catalog_outbox_events`
  - Eventing (1): `event_outbox`
  - CPO history (9): `cpo_pricing_snapshots`, `cpo_pricing_products`, `cpo_pricing_lines`, `cpo_policy_snapshots`, `cpo_policy_clauses`, `cpo_review_events`, `cpo_price_comparisons`, `cpo_comparison_lines`, `cpo_notifications`

Introducing `mongos`, config-server replica sets, chunk balancing, and two-phase cross-shard commits before a measured capacity or latency bottleneck exists would add failure modes and latency without measurable benefit. This ADR defines the mandatory, executable reassessment gate and all six governance pillars required before sharding may ever be activated.

---

## 2. Decision

Sharding remains **deferred** on the replica-set deployment target until:

1. All four measurable **Activation Gates** are met simultaneously.
2. All six operational pillars (**query sampling**, **`analyzeShardKey`**, **uniqueness**, **cross-shard transactions**, **balancer**, and **failback**) pass deterministic verification via `npm run mongo:sharding-reassess` (`nodejs/src/infrastructure/mongodb/shardingReassessment.ts`).
3. At least two distinct human/architect roles record explicit `APPROVE` verdicts on the exact commit SHA. Automated agents or scripts are structurally forbidden from self-approving sharding activation.

### Decision Flow

```mermaid
flowchart TD
    Start["Trigger PLAT-004 Reassessment<br/>(npm run mongo:sharding-reassess)"] --> Candidate{"Collection in 17<br/>deferred-candidate list?"}
    Candidate -- "No (unsharded / retention-first / unknown)" --> FailClosed["Fail Closed<br/>ShardingReassessmentError"]
    Candidate -- "Yes" --> Gates{"All 4 Activation Gates Met?<br/>Capacity + Working Set + Write + Key Quality"}
    Gates -- "No" --> StayDeferred["Decision: deferred<br/>Target: replica-set"]
    Gates -- "Yes" --> Pillars{"All 6 Pillars Pass?<br/>Query Sampling, analyzeShardKey,<br/>Uniqueness, Transactions, Balancer, Failback"}
    Pillars -- "No" --> StayDeferred
    Pillars -- "Yes" --> Human{"Signed Multi-Role Human<br/>ADR Approval Present?"}
    Human -- "No" --> Ready["Decision: ready-for-human-approval<br/>Target: replica-set (activationAllowed=false)"]
    Human -- "Yes (non-automated, >=2 distinct roles)" --> Approved["Decision: approved-for-activation<br/>Target: sharded-cluster"]
```

---

## 3. Activation Gates (Twelve-Factor Configurable)

All activation thresholds are configured via environment variables (documented in `.env.example` and `nodejs/.env.example`) and loaded by `loadShardingReassessmentConfig`:

| Gate ID | Environment Threshold | Requirement |
| --- | --- | --- |
| `single-shard-capacity` | `MONGODB_SHARDING_GATE_STORAGE_PCT=70`, `MONGODB_SHARDING_GATE_STORAGE_DAYS=14` | Primary data + index bytes >= 70% of provisioned storage sustained for >= 14 days **after** `REL-005` retention and archival policies are active. |
| `working-set-pressure` | `MONGODB_SHARDING_GATE_SLO_DAYS=7` | Read SLO breached for >= 7 days with WiredTiger cache eviction pressure (`> 85%` per `REL-004`) **after** index/query tuning and vertical scaling are exhausted. |
| `write-throughput` | `MONGODB_SHARDING_GATE_SLO_DAYS=7` | Write SLO / replication lag / primary CPU breached for >= 7 days **after** batching, retention, and vertical scaling, backed by a production-like load-test reproduction. |
| `shard-key-quality` | `MONGODB_SHARDING_MIN_ANALYZE_SAMPLES=1000` | `analyzeShardKey` over sampled production-like traffic confirms sufficient cardinality, bounded frequency skew, non-monotonic write spread, and >= 80% targeted reads and writes. |

---

## 4. Six Mandatory Governance Pillars

### 4.1 Query Sampling (`configureQueryAnalyzer`)

- Sampling is permitted **only** on the 17 `deferred-candidate` collections. Unsharded and retention-first collections fail closed.
- Enable sampling with a bounded rate cap (`MONGODB_SHARDING_QUERY_SAMPLING_MAX_PER_SEC=10` default) to prevent primary CPU/disk saturation:
  ```js
  db.adminCommand({
    configureQueryAnalyzer: "daily_ev_news_agent.<candidate_collection>",
    mode: "full",
    samplesPerSecond: 5
  });
  ```
- Collect at least 24 hours of representative traffic (minimum 1 hour for staging load-test validation) covering ingestion, editorial publishing, CPO review, and outbox dispatch windows.
- Sampling is payload-blind for audit artifacts: retain only command shape metrics and `analyzeShardKey` summaries, never raw secrets or personal data.
- Teardown is mandatory immediately after capture:
  ```js
  db.adminCommand({
    configureQueryAnalyzer: "daily_ev_news_agent.<candidate_collection>",
    mode: "off"
  });
  ```

### 4.2 `analyzeShardKey` Evaluation Protocol

Execute `analyzeShardKey` for each candidate using its declared `proposedKey` in `mongoDistributionPolicy.candidates`:

```js
db.adminCommand({
  analyzeShardKey: "daily_ev_news_agent.<candidate_collection>",
  key: { cpoKey: 1, id: 1 },
  keyCharacteristics: true,
  readWriteDistribution: true
});
```

Acceptance thresholds enforced by `evaluateAnalyzeShardKeyReport`:

- `sampleSize >= 1000` (`MONGODB_SHARDING_MIN_ANALYZE_SAMPLES`)
- `cardinality >= 100` distinct shard-key values
- `maxFrequencyShare <= 0.15` (no single hot key creating indivisible jumbo chunks)
- `monotonicity === "not monotonic"` (avoid single-shard append hotspots)
- `targetedReadPct >= 80%` and `targetedWritePct >= 80%` (avoid scatter-gather dominance)

### 4.3 Uniqueness Strategy

MongoDB enforces global uniqueness across shards **only** when the shard key is a prefix of the unique index. `npm run mongo:distribution-policy` currently surfaces every incompatible unique index across the 17 deferred candidates, including:

| Candidate Collection | Proposed Shard Key | Incompatible Unique Indexes | Required Mitigation Options |
| --- | --- | --- | --- |
| `raw_items` | `{ sourceId: 1, _id: 1 }` | `sourceId_1_externalId_1` | `compound-prefix-migration` or `proxy-unique-collection` |
| `articles` | `{ sourceId: 1, _id: 1 }` | `rawItemId_1` | `compound-prefix-migration` (`{ sourceId: 1, rawItemId: 1 }`) or `proxy-unique-collection` |
| `posted_news` | `{ articleId: "hashed" }` | `id_1`, `dedupeKey_1`, `xPostId_1` | `proxy-unique-collection` (unsharded authority index) + `application-idempotency-guard` |
| `catalog_products` | `{ vendorCode: 1, id: 1 }` | `id_1`, `vendorCode_1_sku_1` | `compound-prefix-migration` or `proxy-unique-collection` |
| `catalog_import_jobs` | `{ vendorCode: 1, id: 1 }` | `id_1`, `vendorCode_1_idempotencyKey_1` | `compound-prefix-migration` or `proxy-unique-collection` |
| `catalog_outbox_events` | `{ aggregateId: "hashed" }` | `id_1`, `aggregateId_1_aggregateVersion_1_eventType_1`, `broker.id_1` | `proxy-unique-collection` + `application-idempotency-guard` |
| `event_outbox` | `{ aggregateId: "hashed" }` | `eventId_1`, `topic_1_idempotencyKey_1` | `proxy-unique-collection` + `application-idempotency-guard` |
| `cpo_*` (9 collections) | `{ cpoKey: 1, id: 1 }` | `id_1` (plus `cpoKey_1_fingerprint_1` on `cpo_pricing_snapshots` and `cpo_policy_snapshots`) | `compound-prefix-migration` (`{ cpoKey: 1, id: 1 }`) or `proxy-unique-collection` |

No unique index may be dropped silently to satisfy `shardCollection`. Every incompatible non-`_id` unique index must have a **verified** mitigation strategy before activation passes.

### 4.4 Cross-Shard Transaction Policy

- **Durability invariants remain unchanged:** `readConcern: "snapshot"`, `writeConcern: "majority"`, `j: true`, and `maxCommitTimeMS <= 15000` (`MONGODB_TRANSACTION_MAX_COMMIT_TIME_MS`).
- **Cross-shard budget:** Cross-shard two-phase commit transactions must remain `<= 10%` of total transactional writes. Dominant business transactions must co-locate parent and child records on the same shard key (e.g., `cpoKey` for CPO comparison writes, `vendorCode` for catalog writes).
- **Outbox scatter-gather prohibition:** `event_outbox` and `catalog_outbox_events` cannot be sharded on `{ aggregateId: "hashed" }` without an explicit verified `partitionedClaimStrategy` (for example, shard-local due-event polling leases per shard range); otherwise global `status + nextAttemptAt` claims degrade into scatter-gather across every shard.

### 4.5 Balancer and Chunk-Migration Policy

- **Bounded UTC Active Window:** Balancer migrations run exclusively inside an explicit off-peak UTC window (for example `01:00`–`05:00` UTC; never an unbounded 24/7 window).
- **Chunk Sizing:** Target chunk size must stay within `[32, 1024]` MiB (default `128` MiB) to balance migration cost against jumbo-chunk risk.
- **Replication-Lag Circuit Breaker:** Balancer must pause automatically whenever secondary replication lag exceeds the `REL-004` threshold (`<= 30s`, recommended pause threshold `20s`).
- **Shard Draining:** Any shard removal uses controlled `removeShard` draining during the active window with `npm run mongo:distribution-readiness` and `npm run mongo:reconcile` verification after draining completes.

### 4.6 Failback and Rollback Procedure

Before sharding any collection in production, an executable failback plan must be verified:

1. **Pre-cutover verified backup:** Capture a checksummed `mongodump --oplog` snapshot (or storage snapshot + PITR anchor per `REL-003`) before running `sh.shardCollection`.
2. **Primary failback paths:**
   - **Online unsharding (`unshardCollection`):** MongoDB 8 supports `unshardCollection` to move a sharded collection back to a single primary shard without full cluster rebuild when the dataset fits within single-shard capacity.
   - **Online resharding (`reshardCollection`):** When skew or scatter-gather is caused by key choice rather than sharding itself, reshard in place with a proven replacement key.
   - **Isolated replica-set restore (`isolated-snapshot-restore`):** Restore the checksummed `mongodump --oplog` archive into an isolated 3-member PSS replica set, execute `npm run mongo:reconcile` (0 orphan references + matching audit hash) and `npm run mongo:query-plans`, then perform a controlled `MONGODB_URI` cutover.
3. **Bounds and Abort Triggers:**
   - `RPO = 0` for committed `w: "majority", j: true` writes; `RTO <= 60` minutes (target `30` minutes).
   - At least two objective abort triggers must be pre-declared (e.g., p95 write latency `> 250ms` sustained for `10m`, replication lag `> 30s` or chunk migration stall `> 15m`, or transaction abort rate `> 10%` per `REL-004`).

---

## 5. Consequences

- **Positive:** Prevents premature operational complexity (`mongos`, config servers, balancer tuning, two-phase commits) while codifying an objective, repeatable, and idempotent engineering gate (`npm run mongo:sharding-reassess`).
- **Positive:** Guarantees that global uniqueness and transactional outbox semantics cannot be weakened silently during future scale-out.
- **Trade-off:** Sharding cannot be enabled on short notice without first completing `REL-001` (3-member HA), `REL-002` (TLS/auth), `REL-003` (verified backups), `REL-005` (retention), query sampling, and multi-role human ADR sign-off.

---

## 6. Verification Commands

Run from `nodejs/`:

```bash
npm run mongo:distribution-policy
npm run mongo:sharding-reassess -- --dry-run --collection cpo_comparison_lines
npx vitest run tests/mongoShardingReassessment.test.ts
node --import tsx ./node_modules/@cucumber/cucumber/bin/cucumber.js --config cucumber.mjs --tags "@DEN-21"
npm run verify:fast
```

---

## 7. Related Backlog Items & References

- `PLAT-004` (`DEN-21`): Reassess MongoDB sharding only after an activation gate is met.
- `REL-001`, `REL-002`, `REL-003`, `REL-004`, `REL-005`: Prerequisite HA, security, recovery, observability, and retention gates.
- [ADR-0010](ADR-0010-MONGODB-NATIVE-PERSISTENCE.md): MongoDB-native authoritative persistence.
- [MongoDB Migration Report](MONGODB_MIGRATION_REPORT.md): Baseline workload and deferred sharding inventory.
- [REL-004 Observability Gates](REL-004-OBSERVABILITY-GATES.md): Latency, WiredTiger cache, disk, lag, and transaction abort thresholds.
