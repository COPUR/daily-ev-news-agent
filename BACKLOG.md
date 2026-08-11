# Backlog

Last reviewed: 2026-08-11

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
| REL-004 | P1 | Observability | Alert on query latency, pool saturation, working set, disk, replication lag, transaction aborts, outbox age, and DLQ | Alerts have tested thresholds, owner, and runbook link |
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
| CPO-004 | P0 | Parsers | Expand official CPO tariff parser fixture coverage | Each enabled official profile has deterministic AC/DC/fee fixtures |
| CPO-005 | P1 | Fallback | Add controlled aggregator fallback where official data is unavailable | Origin/confidence is explicit; official authority wins deterministically |
| CPO-012 | P2 | Quality | Tune anomaly alerts and low-confidence review | Thresholds are configurable and evaluated against historical snapshots |
| CPO-013 | P2 | Coverage | Discover and onboard remaining licensed operators | Registry/source policy and fixtures are updated without duplicate authorities |

## Platform and architecture

| ID | Priority | Area | Task | Definition of done |
| --- | --- | --- | --- | --- |
| PLAT-001 | P0 | Documentation | Keep Markdown, API inventory, PlantUML sources, and SVG renders synchronized | `node scripts/check_docs_integrity.mjs` and PlantUML checks pass in CI |
| PLAT-002 | P1 | Event consumers | Add durable inbox claims for every external consumer that mutates authority | Duplicate and crash-after-effect tests prove idempotent processing |
| PLAT-003 | P1 | Catalog projections | Run Redis/Elasticsearch dispatcher failure and replay drills | Projection loss/rebuild and stale-event version protection are demonstrated |
| PLAT-004 | P2 | Distribution | Reassess MongoDB sharding only after an activation gate is met | `analyzeShardKey`, query sampling, uniqueness, transaction, balancer, and failback ADR approved |
| PLAT-005 | P1 | Secrets | Integrate managed secret provider with workload identity | Short-lived access and audited rotation work without mounted static credentials |
| PLAT-006 | P0 | Scraper improvement | Implement the restricted consumer for `scraper.improvement.implementation.requested.v1` | Inbox/idempotency, immutable patch artifact, isolated worktree, bounded tests, audit evidence, crash recovery, and no deployment authority are proven |
| PLAT-007 | P1 | MCP operations | Implement the governed local [Pipeline Operations MCP](docs/PIPELINE_OPERATIONS_MCP_TODO.md) without weakening the read-only Business MCP | Preview, trigger, status, and failed-source retry workflows pass authorization, elicitation, idempotency, concurrency, transactional command/outbox, audit, failure-recovery, guardrail, and local protocol tests |

## Completed migration baseline

- MongoDB 8/Mongoose 9 are the only active application persistence stack.
- All 40 authoritative collections are classified by the distribution policy.
- Reconciliation covers 12 reference edges; critical query-plan guards cover ten
  indexed paths.
- Prisma dependencies/schema/generation, SQLite files/startup, local JSON
  authorities, and SQL-shaped adapters are removed from active runtime and tests.
- Docker Compose and Docker Desktop Kubernetes use MongoDB replica-set topology.
- Transactional outbox, idempotency, dead-letter/replay, cache/search derivation,
  and DDD/hex boundary guardrails are active.
