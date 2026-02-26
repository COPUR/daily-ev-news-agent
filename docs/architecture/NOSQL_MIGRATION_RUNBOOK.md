# NoSQL Migration Runbook

Last updated: 2026-02-26

## Purpose

Bootstrap and transfer existing runtime data into NoSQL collections used by CPO pricing and dedup engine cutover path.

## Commands

Run all migrations:

```bash
npm --prefix nodejs run migrate:nosql
```

Run idempotency smoke mode (runs bootstrap twice and fails if second run mutates state unexpectedly):

```bash
npm --prefix nodejs run migrate:nosql:smoke
```

Dry run:

```bash
npm --prefix nodejs run migrate:nosql -- --dry-run
```

Run only CPO source-catalog migration:

```bash
npm --prefix nodejs run migrate:cpo-sources
```

Run only dedup SQL -> NoSQL migration:

```bash
npm --prefix nodejs run migrate:dedup-sql
```

Custom dedup bootstrap run id:

```bash
npm --prefix nodejs run migrate:dedup-sql -- --run-id=dedup_legacy_sql_bootstrap_v2
```

Write full audit summary JSON to a file:

```bash
npm --prefix nodejs run migrate:nosql -- --audit-file=./.runtime/migrations/nosql_migration_summary.json
```

## Output

Each migration command prints a JSON summary containing:

- `storagePath`
- migrated counts (`seededCount`, `candidateCount`, `clusterCount`, etc.)
- `skipped` and `reason` when source data is empty

This JSON output is intended for audit trails and CI smoke checks.

For `migrate:nosql`, summary includes:

- `migrationId`
- `startedAt`, `finishedAt`
- per-step summaries under `steps`
- `summaryHash` (SHA-256 of core summary payload)
- optional persisted summary at `--audit-file` path
