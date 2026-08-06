# Roadmap

Last reviewed: 2026-08-06

## Direction

The supported product is a Node.js modular monolith with DDD/hexagonal
boundaries, native Mongoose/MongoDB persistence, a transactional outbox, and
human-authorized external publication. Kafka/RabbitMQ, Redis, Elasticsearch, and
model providers remain derived or optional integrations.

## Milestones

| Milestone | Outcome | State |
| --- | --- | --- |
| Native persistence cutover | MongoDB is sole authority; Prisma/SQLite/JSON stores decommissioned and reconciled | Completed |
| Architecture consolidation | Bounded contexts, ports/adapters, native indexes, distribution policy, diagrams, and guardrails | Completed locally |
| Production reliability | Multi-member MongoDB, TLS/auth, backup/PITR, restore/failover, capacity and alert evidence | Next |
| Editorial quality | Blocked-source fallback, signal calibration, harness evaluation, trace correlation | Planned |
| Projection/event operations | Inbox coverage, Redis/search replay, broker/DLQ chaos drills | Planned |
| Measured scale | Retention first; partition/shard only after evidence and ADR | Conditional |

## Decision rules

1. One authoritative MongoDB write path; all projections are rebuildable.
2. No SQL compatibility layer, speculative index, cache authority, or unmeasured
   sharding.
3. AI output remains untrusted and cannot authorize publishing, configuration,
   secrets, migration, catalog administration, or infrastructure.
4. Every production claim requires tests or operational evidence for the failure
   mode it covers.

Actionable work is tracked in [BACKLOG.md](BACKLOG.md); architecture decisions and
migration evidence are indexed in [docs/README.md](docs/README.md).
