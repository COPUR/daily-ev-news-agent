# Backlog

Last reviewed: 2026-09-05

Completed implementation history is preserved by Git, ADRs, and the
[MongoDB migration report](docs/architecture/MONGODB_MIGRATION_REPORT.md). This
file lists work that remains actionable; it does not retain obsolete
Prisma/SQLite-era implementation instructions.

## Priority legend

- `P0`: required before production use or correctness-critical release
- `P1`: reliability, product quality, or operability improvement
- `P2`: measured scale or optimization work

## Production reliability

| ID | Priority | Area | Task | Definition of done |
| --- | --- | --- | --- | --- |
| REL-001 | P0 | MongoDB HA | Replace local single-member `rs0` with three voting members or managed MongoDB | Primary failover, majority-write, lag, network-partition, restore, RPO/RTO, and multi-worker lease drills pass |
| REL-002 | P0 | Security | Enable MongoDB TLS/authentication and least-privilege application/backup identities | Rotation and denied-access tests pass; no shared admin credential in application workload |
| REL-003 | P0 | Recovery | Establish snapshot/PITR retention and isolated restore rehearsal | Scheduled backup has checksum, retention, restore duration, reconciliation hash, and signed evidence |
| REL-005 | P1 | Retention | Bound operational/audit collection growth before any sharding decision | Retention/archival policies and recovery expectations are approved and load-tested |

## Ingestion and editorial quality

| ID | Priority | Area | Task | Definition of done |
| --- | --- | --- | --- | --- |
| LOG-REL-001 | P0 | Ingestion | Add feed/API-first fallback for repeatedly blocked scrape sources | Three daily runs show accepted records or an explicit source-disabled reason |
| LOG-REL-002 | P1 | Signals | Calibrate source-specific signal thresholds and term packs | False-negative rate improves without reducing topic precision in fixtures |
| LOG-REL-005 | P2 | Source health | Add zero-ingestion streak analytics with reason buckets | API/dashboard expose bounded counters and top causes |
| HARN-008 | P1 | Editorial harness | Decide whether validated shadow recommendations enter review | Signed workflow decision and editorial acceptance test retain human authority |
| HARN-009 | P1 | Tracing | Select OpenTelemetry collector/backend | Exported traces correlate with pipeline, outbox, and harness ledger IDs |

## CPO pricing

| ID | Priority | Area | Task | Definition of done |
| --- | --- | --- | --- | --- |
| CPO-005 | P1 | Fallback | Add controlled aggregator fallback where official data is unavailable | Origin/confidence is explicit; official authority wins deterministically |
| CPO-012 | P2 | Quality | Tune anomaly alerts and low-confidence review | Thresholds are configurable and evaluated against historical snapshots |

## Platform and architecture

| ID | Priority | Area | Task | Definition of done |
| --- | --- | --- | --- | --- |
| PLAT-001 | P0 | Documentation | Keep tracked Markdown, API inventory, PlantUML sources, and SVG renders synchronized | A tracked-document manifest excludes historical/untracked material; CI runs a pinned PlantUML syntax check, renders to a temporary directory, and rejects SVG drift in addition to `node scripts/check_docs_integrity.mjs` |
| PLAT-002 | P1 | Event consumers | Add durable inbox claims for every external consumer that mutates authority | Duplicate and crash-after-effect tests prove idempotent processing |
| PLAT-003 | P1 | Catalog projections | Run Redis/Elasticsearch dispatcher failure and replay drills | Projection loss/rebuild and stale-event version protection are demonstrated |
| PLAT-004 | P2 | Distribution | Reassess MongoDB sharding only after an activation gate is met | `analyzeShardKey`, query sampling, uniqueness, transaction, balancer, and failback ADR approved |
| PLAT-005 | P1 | Secrets | Integrate managed secret provider with workload identity | Short-lived access and audited rotation work without mounted static credentials |
| PLAT-006 | P0 | Scraper improvement | Implement the restricted consumer for `scraper.improvement.implementation.requested.v1` | Inbox/idempotency, immutable patch artifact, isolated worktree, bounded tests, audit evidence, crash recovery, and no deployment authority are proven |
| DDD-EDA-029 | P1 | Application boundaries | Remove direct Mongoose/model access from legacy HTTP routes and close the guardrail bypass | Every route invokes an application command/query port; the machine-readable context map rejects direct `infrastructure/mongodb` and cross-context persistence imports |
| PLAT-008 | P1 | Delivery | Promote one verified artifact digest through protected environments instead of rebuilding per stage | CI produces the signed image/SBOM/provenance once; release and deployment use the same digest with approvals, smoke evidence, and rollback |
| PLAT-009 | P1 | Supply chain | Pin GitHub Actions and base/service images and enforce artifact vulnerability/signature policy | Action SHAs and image digests are reviewed/automated; policy rejects disallowed critical findings and unsigned production artifacts |
| PLAT-010 | P1 | Eventing CI | Extend the Kafka topology smoke into an end-to-end business mutation, outbox dispatch, consume, duplicate, and crash-after-effect test | CI proves one authoritative effect under redelivery and retains replay/audit evidence |
| PLAT-011 | P1 | Event contracts | Amend ADR-0001 and replace the producer-specific Node envelope `version` with explicit `schemaVersion` and `aggregateVersion` before admitting new external consumers | Every producer/consumer has compatibility fixtures and an overlap/deprecation path; legacy events translate deterministically without confusing contract and aggregate versions |
| ARCH-001 | P2 | Go/AWS feasibility | Execute Gate G0 and the read-only pilot from the [complete architecture package](docs/aws-serverless/README.md) for a separate Go-native Lambda `provided.al2023`/Arm repository | Workload baseline, capability disposition, Arm/x86 and Node/Lambda/Fargate comparison, low/base/peak cost model, DDD ownership, ephemeral AWS tests, restore/rollback evidence, and a decision ADR approve or reject repository creation without introducing a second authority |

## Completed migration baseline

- MongoDB 8/Mongoose 9 are the only active application persistence stack.
- All 48 authoritative collections are classified by the distribution policy.
- LOG-REL-002 calibrated source-specific signal thresholds, expanded EV/Battery,
  Megawatt Charging, and SDV Zonal/OTA term packs, enforced fail-closed signal
  validation and canonicalization across catalog and `/sources` routes, and
  verified zero false negatives/positives with 100% topic precision in
  `nodejs/tests/fixtures/signals/calibrationFixtures.v1.json`.
- REL-004 delivered payload-blind MongoDB command latency, pool, WiredTiger,
  replica-lag, transaction, disk, three-channel outbox, DLQ, and collector-health
  signals; tested Prometheus thresholds carry explicit owners and a single
  incident runbook. See
  [REL-004 observability gates](docs/architecture/REL-004-OBSERVABILITY-GATES.md).
- PLAT-007 delivered the governed local Pipeline Operations MCP with preview,
  trigger, status, immutable failed-source retry, transactional command/audit/
  outbox acceptance, crash recovery, and a separate four-tool authorization
  boundary. See [ADR-0021](docs/architecture/ADR-0021-GOVERNED-PIPELINE-OPERATIONS-MCP.md)
  and the [delivery record](docs/PIPELINE_OPERATIONS_MCP_TODO.md).
- CPO-004 covers all 16 enabled official profiles with deterministic AC/DC and
  fee-policy contracts: 14 versioned generic-profile fixtures plus dedicated
  ZES and SolarŞarj suites. The CPO TDD gate executes every `cpo*.test.ts` suite.
- CPO-013 refreshes the sanitized catalog from EPDK's separate official license
  endpoint (`apigateway.epdk.gov.tr/sarjAgiIsletmeciLisansiSorgula`), validates
  unique active license authorities, and reconciles 180 active licenses as of
  2026-08-27. Removed licenses are retained but disabled; FASTİN, INTEREN, and
  ASTOR ŞARJ are newly onboarded.
- Reconciliation covers 12 reference edges; critical query-plan guards cover ten
  indexed paths.
- Prisma dependencies/schema/generation, SQLite files/startup, local JSON
  authorities, and SQL-shaped adapters are removed from active runtime and tests.
- Docker Compose and Docker Desktop Kubernetes use MongoDB replica-set topology.
- Transactional outbox, stable event identities on covered flows,
  dead-letter/replay, cache/search derivation, and DDD/hex boundary guardrails are
  active; complete mutating-consumer inbox coverage remains `PLAT-002`.
- Release-image publication now reruns the complete CI workflow for the exact
  protected-branch tip, builds AMD64/ARM64 once, scans and smokes the final
  digest, verifies signature/provenance, and promotes only that digest. GitHub
  branch rules and protected environment deployment remain external delivery
  cutovers; releases fail closed while the required active branch rules are absent.
