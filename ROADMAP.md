# Roadmap

Last updated: 2026-02-11

## Direction
Project direction is **full migration to Node.js runtime** in `/nodejs`, with Python runtime kept temporarily as legacy fallback.

## Phases

| Phase | Window | Goal | Exit criteria |
|---|---|---|---|
| Phase 1 (current) | 2026-02-11 to 2026-02-20 | Feature parity in Node | End-to-end pipeline + dashboard + newsletter lifecycle working in Node |
| Phase 2 | 2026-02-21 to 2026-03-05 | Migration hardening | Vitest coverage for core flows, Docker runtime, stable local runbook |
| Phase 3 | 2026-03-06 to 2026-03-20 | Cutover | Node becomes default; Python scheduler/API frozen |
| Phase 4 | 2026-03-21 to 2026-04-10 | Post-cutover stabilization | Performance tuning, recovery drills, publishing auditability |

## Active outcomes
1. Finalize Node API + dashboard contract and remove Python dashboard dependency.
2. Validate multilingual scraping (TR/EN/CN/RU/EU languages) through enrichment and ranking.
3. Complete migration docs and runbook for local + Docker deployment.
4. Add CI pipeline for Node build/test/prisma checks.

## Detailed migration roadmap
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/NODE_MIGRATION_ROADMAP.md`
