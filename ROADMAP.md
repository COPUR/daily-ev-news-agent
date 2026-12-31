# Roadmap

Last reviewed: 2026-09-01

## Direction

The supported product is a Node.js modular monolith with DDD/hexagonal
boundaries, native Mongoose/MongoDB persistence, a transactional outbox, and
human-authorized external publication. Kafka/RabbitMQ, Redis, Elasticsearch, and
model providers remain derived or optional integrations.

## Milestones

| Milestone | Outcome | State |
| --- | --- | --- |
| Native persistence cutover | MongoDB is sole authority; Prisma/SQLite/JSON stores decommissioned and reconciled | Completed |
| Architecture consolidation | Bounded contexts, ports/adapters, native indexes, distribution policy, diagrams, and guardrails | Completed; all HTTP routes invoke application ports and the machine-readable context map rejects direct `infrastructure/mongodb` and cross-context persistence imports (`DDD-EDA-029` closed) |
| Production reliability | Multi-member MongoDB, TLS/auth, backup/PITR, restore/failover, capacity and alert evidence | Next |
| Editorial quality | Blocked-source fallback, signal calibration, harness evaluation, trace correlation | Planned |
| Projection/event operations | Inbox coverage, Redis/search replay, broker/DLQ chaos drills | Planned |
| Measured scale | Retention first; partition/shard only after evidence and ADR | Conditional |
| Go/AWS serverless feasibility | Use the complete [architecture package](docs/aws-serverless/README.md) to benchmark one read-only/shadow context on Lambda `provided.al2023`/Arm and compare cost, latency, reliability, ownership, and migration risk with the current runtime | Conditional; decision blueprint complete, implementation not started |

## Decision rules

1. One authoritative MongoDB write path; all projections are rebuildable.
2. No SQL compatibility layer, speculative index, cache authority, or unmeasured
   sharding.
3. AI output remains untrusted and cannot authorize publishing, configuration,
   secrets, migration, catalog administration, or infrastructure.
4. Every production claim requires tests or operational evidence for the failure
   mode it covers.
5. A separate Go/AWS repository is created only after its readiness gates pass;
   it does not create a second authority or imply a big-bang rewrite.

Actionable work is tracked in [BACKLOG.md](BACKLOG.md); architecture decisions and
migration evidence are indexed in [docs/README.md](docs/README.md). The conditional
serverless option is detailed in the
[Go/AWS repository plan](docs/GO_AWS_SERVERLESS_REPOSITORY_PLAN.md).
The complete solution, BOMs, DDD, CI/CD, security/operations, implementation WBS,
and traceability are indexed in the
[AWS serverless architecture package](docs/aws-serverless/README.md).
