# Roadmap

Last updated: 2026-02-11

## Direction
Project direction is **Node.js-only runtime** in `/nodejs`, focused on reliability, observability, and delivery quality.

## Phases

| Phase | Window | Goal | Exit criteria |
|---|---|---|---|
| Phase 1 (current) | 2026-02-17 to 2026-03-01 | Runtime hardening | Stable end-to-end pipeline + dashboard + newsletter lifecycle in Node |
| Phase 2 | 2026-03-02 to 2026-03-16 | Quality guardrails | Coverage gates, CI reliability, deterministic local runbook |
| Phase 3 | 2026-03-17 to 2026-03-31 | Ops maturity | Recovery drills, observability baselines, publishing auditability |
| Phase 4 | 2026-04-01 to 2026-04-20 | Scale readiness | Performance tuning and deployment simplification |

## Active outcomes
1. Keep Node API + dashboard contract stable for local and docker runtimes.
2. Validate multilingual scraping (TR/EN/CN/RU/EU languages) through enrichment and ranking.
3. Maintain runbook and CI/CD docs aligned with production behavior.
4. Enforce repository hygiene with Node-only guardrails and coverage gates.
