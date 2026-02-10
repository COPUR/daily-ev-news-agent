# Roadmap

Last updated: 2026-02-10

## Scope
This roadmap focuses on making the local-first Daily EV News Agent reliable for daily use, then improving quality for Turkish EV/SDV/Battery context, then hardening operations.

## Milestones

| Phase | Target window | Goal | Exit criteria |
|---|---|---|---|
| Phase 0 (complete) | 2026-02-10 | MVP foundation | End-to-end pipeline, DB persistence, FastAPI, Streamlit, scheduler, tests |
| Phase 1 | 2026-02-11 to 2026-03-15 | Reliability and compliance hardening | Source polling windows enforced, retries implemented, auth wiring complete, scrape compliance logs |
| Phase 2 | 2026-03-16 to 2026-05-15 | Content quality and Turkish optimization | Language-aware dedup tuning, improved key-facts, citation guard, manual cluster review |
| Phase 3 | 2026-05-16 to 2026-07-15 | Operational readiness | Alembic migrations, paginated APIs, metrics endpoint, backup/restore, E2E CI |
| Phase 4 | 2026-07-16 to 2026-09-01 | Distribution and product polish | Publishing integrations, source health dashboard, optional bilingual post output |

Current status snapshot:
- Phase 1 partially complete: polling windows, retries, auth wiring implemented.
- Phase 2 partially complete: source health dashboard shipped; Turkish runtime path already available.
- Phase 3 started: production compose, Kubernetes manifests, and CI/CD workflows added.

## Detailed plan by phase

## Phase 1: Reliability and compliance
1. Implement scheduler gating by source `polling_minutes`.
2. Add retry/backoff engine and retry history in logs.
3. Use source-level `auth_json` consistently in all connectors.
4. Improve scraping metadata capture and error classification.
5. Persist robots allow/deny checks for audit.

## Phase 2: Quality and Turkish context
1. Add Turkish-aware dedup thresholds and embedding defaults.
2. Expand fact extraction for Turkish units/entities.
3. Add ranking weight config by topic/source trust.
4. Add citation coverage validation before saving post.
5. Add dashboard controls for cluster correction.

## Phase 3: Operational readiness
1. Add Alembic and baseline migration.
2. Add API pagination for heavy list endpoints.
3. Add metrics endpoint and run health indicators.
4. Add backup and restore scripts for SQLite/Postgres.
5. Add deterministic end-to-end CI tests.

## Phase 4: Distribution and polish
1. Add outbound publisher adapters (Slack/email/webhook).
2. Add source health analytics in dashboard.
3. Add optional bilingual generation flow (`tr` and `en`).
4. Add release checklist and runbook docs.

## Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Scrape source layout changes | Missing or low-quality ingestion | Per-source rules, regression tests, and source health alerts |
| Model output format drift | Post generation parse failures | Strict JSON prompt contract with fallback generation path |
| High latency in enrichment | Slow runs and schedule overlap | Enrichment caps, request timeouts, and staged retries |
| Turkish semantic drift in dedup | Over-merge or under-merge clusters | Language-specific thresholds and validation set |

## KPIs
1. Successful daily run rate >= 98%.
2. Duplicate false-positive rate <= 5%.
3. Daily post generated within 15 minutes of run start.
4. Citation coverage = 100% of bullets.
5. Turkish post quality pass rate >= 90% on review checklist.
