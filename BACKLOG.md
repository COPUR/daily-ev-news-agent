# Backlog

Last updated: 2026-02-11

## Priority legend
- `P0`: required for Node cutover
- `P1`: quality and reliability improvements
- `P2`: deployment and scale improvements

## Active backlog

| ID | Priority | Area | Task | Definition of done |
|---|---|---|---|---|
| N-001 | P0 | Build | Resolve all TypeScript compile issues in `/nodejs/src` | `npm run build` passes |
| N-002 | P0 | Runtime | Validate full pipeline run in Node (ingestion -> daily post) | `npm run run:pipeline` succeeds and persists run/post data |
| N-003 | P0 | Dashboard | Verify all dashboard tabs against Node API endpoints | No runtime fetch errors in browser console |
| N-004 | P0 | Migration | Produce Node migration roadmap and cutover plan docs | Docs published under `/nodejs/docs` |
| N-005 | P0 | Deployment | Add Node Dockerfile and compose profile | `docker compose up --build` runs successfully in `/nodejs` |
| N-006 | P1 | Testing | Add Vitest coverage for URL normalization and dedup clustering | Tests added and passing |
| N-007 | P1 | Newsletter | Add tests for status transitions and rollback | Invalid transitions rejected; rollback verified |
| N-008 | P1 | Config | Improve runtime config/secrets validation and update behavior | Config updates reflect safely and persist in `.env` |
| N-009 | P2 | CI/CD | Harden Node CI/CD (cache, release tagging, compose smoke) | Node CI includes deterministic cache and release path checks |
| N-010 | P2 | Data | Optional migration script from Python SQLite schema to Prisma schema | One-time migration script documented and repeatable |

## Completed in this pass
- Added Node migration docs:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/NODE_MIGRATION_ROADMAP.md`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/NODE_MIGRATION_PLAN.md`
- Added Node runbook:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/README.md`
- Added Node containerization:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/Dockerfile`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docker-compose.yml`
- Added Node tests:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/url.test.ts`
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/dedup.test.ts`
- Refactored dedup clustering for testability and fixed pipeline warning logger behavior.
- Added Node CI workflow:
  - `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/.github/workflows/ci-node.yml`
