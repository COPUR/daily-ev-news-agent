# Node.js Migration Roadmap

Last updated: 2026-02-11

## Objective
Replace the legacy Python API/dashboard runtime with a single Node.js stack while preserving behavior:
- ingestion (RSS/scrape/X/Grok)
- enrichment + dedup + ranking
- one daily post generation
- DB persistence + run logs
- newsletter draft/authorize/post lifecycle
- local web dashboard + observability

## Phases

| Phase | Window | Deliverables | Exit criteria |
|---|---|---|---|
| Phase 0 | Complete | Node workspace scaffold (`ExpressJS + Prisma + dashboard`) | API boots, dashboard loads, schema generated |
| Phase 1 | Current | Pipeline parity with Python | End-to-end run creates `raw_items`, `articles`, `clusters`, `daily_posts`, logs |
| Phase 2 | Current | Editorial workflow parity | NoSQL newsletter draft lifecycle + editor + status transitions + X publish verification |
| Phase 3 | Next | Ops and deployment parity | Docker + compose + startup runbook + seed and migration scripts |
| Phase 4 | Next | Quality hardening | Vitest suite for URL/dedup/ranking/newsletter transitions, error recovery tests |
| Phase 5 | Next | Cutover + deprecation | Node as default runtime; Python marked legacy and frozen |

## Tracking

### Completed
- Node API endpoints for sources/articles/runs/logs/stats/system config/secrets.
- Multi-source connectors: RSS, scrape, X API, Grok search source.
- Dedup pipeline using URL + title + simhash + local embedding similarity.
- Ranking weights with priority order:
  `Tesla > Hypercars > NVIDIA > Openpilot > BYD > AV > Vehicle Software > BMS > Battery > SDV > EV > Other`.
- Newsletter document lifecycle: `draft`, `authorized`, `posted`, `manual_posted`, `deleted`.
- Dashboard webpages with tabs, charts, logs, config/secrets controls, newsletter preview/editor.

### In Progress
- Node-first docs consolidation and migration/cutover plan finalization.
- Build/test verification in restricted environments without public npm access.

### Pending
- CI workflow for Node (`npm ci`, Prisma generate/push, vitest, build).
- Data migration utility from existing Python SQLite schema to Prisma schema.
- Production deployment profile hardening (health checks, probes, persistent volume policy).
