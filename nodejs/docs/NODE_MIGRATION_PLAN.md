# Node.js Migration Plan

Last updated: 2026-02-11

## 1. Scope and non-goals

### In scope
- Full runtime migration to Node.js (`ExpressJS + Prisma + static dashboard`).
- Feature parity for ingestion, enrichment, dedup, ranking, post generation, persistence, and observability.
- Newsletter editorial flow with draft/authorize/post lifecycle and X publish verification.

### Out of scope (for initial cutover)
- Historical data backfill for all legacy runs (optional one-time migration only).
- New provider integrations beyond current Python scope.

## 2. Architecture mapping (Python -> Node)

| Legacy Python | New Node.js |
|---|---|
| `app/api/main.py` | `src/server.ts` + `src/routes/api.ts` |
| SQLAlchemy models | Prisma schema (`prisma/schema.prisma`) |
| APScheduler | `node-cron` (`src/services/scheduler.ts`) |
| Connectors (`rss/scrape/twitter/grok`) | `src/services/connectors/*` |
| Dedup/ranking/post-generation services | `src/services/dedup.ts`, `ranking.ts`, `postGeneration.ts` |
| Runtime admin/config secrets | `src/services/runtimeAdmin.ts` |
| Streamlit dashboard | Static dashboard (`public/dashboard/*`) served by ExpressJS |
| Newsletter NoSQL workflow | `src/services/newsletterStore.ts` |

## 3. Data migration strategy

### Mode A (recommended): clean cutover
- Start Node with fresh Prisma DB (`DATABASE_URL=file:./data/ev_news_node.db`).
- Keep Python DB untouched for historical reference.
- Seed sources with `npm run seed`.

### Mode B (optional): one-time legacy import
- Export legacy tables (`sources`, `articles`, `daily_posts`, `pipeline_runs`) from Python SQLite.
- Transform to Prisma models:
  - normalize enums (`topic`, `status`, source types),
  - convert JSON text fields,
  - map old IDs to new FK relationships.
- Import in idempotent batches (upsert by natural keys: source `name`, article `normalizedUrl+title+publishedAt`, post `postDate`).

## 4. Cutover plan

1. Prepare Node environment:
   - copy `nodejs/.env.example` to `nodejs/.env`
   - set provider keys and runtime config.
2. Initialize schema:
   - `npm run prisma:generate`
   - `npm run prisma:push`
   - `npm run seed`
3. Execute smoke run:
   - `npm run run:pipeline`
   - verify `/health`, `/stats`, `/pipeline/runs/page`, `/posts/latest`.
4. Switch local operations to Node:
   - run `npm run dev` (or Docker compose in `nodejs/`).
   - use `http://localhost:8000/dashboard/`.
5. Freeze Python writes:
   - stop Python scheduler/API instances.
   - keep Python code read-only during stabilization.

## 5. Rollback plan

- Rollback trigger examples:
  - repeated failed daily runs,
  - post generation regression,
  - newsletter lifecycle integrity issues.
- Steps:
  1. Stop Node runtime.
  2. Restore previous Python runtime and DB.
  3. Preserve Node DB and `.runtime/newsletter_documents.json` snapshots for triage.
  4. Patch Node and re-run acceptance checks before another cutover attempt.

## 6. Validation checklist

- Functional:
  - manual pipeline run succeeds end-to-end,
  - exactly one daily post per day,
  - duplicate clustering sets primary + duplicate statuses,
  - newsletter status transitions enforce guardrails.
- Operational:
  - scheduler triggers at configured UTC time,
  - JSON logs persisted to `pipeline_logs`,
  - dashboard tabs load without backend errors.
- Compliance:
  - scrape connector checks `robots.txt`,
  - user-agent and rate limit config active,
  - X connector disables gracefully when credentials are missing.

## 7. Final deprecation steps

- Mark Python runtime as deprecated in root docs.
- Move active runbook/CI defaults to Node.
- Keep Python branch/tag for historical rollback only.
