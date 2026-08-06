# MongoDB Migration Runbook (Completed)

The one-time Prisma/SQLite and JSON-store bootstrap tools were retired on
2026-08-05. They are not an application startup step and must not be restored to
active scripts.

Migration evidence, checksums, collection counts, rollback artifacts, reference
invariants, and production follow-up are recorded in
[MONGODB_MIGRATION_REPORT.md](MONGODB_MIGRATION_REPORT.md).

The supported ongoing controls are:

```bash
cd nodejs
npm run mongo:indexes
npm run mongo:reconcile
npm run mongo:query-plans
npm run storage:guardrails
```

Restore rehearsals must target an isolated MongoDB database. Only switch
`MONGODB_URI` after reconciliation reports replica-set health, zero orphan
references, the expected collection counts, and reviewed query plans.
