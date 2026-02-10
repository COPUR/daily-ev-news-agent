# Backlog

Last updated: 2026-02-10

## Priority legend
- `P0`: Must-have for reliability/compliance
- `P1`: High-value quality improvements
- `P2`: Operational hardening and scale
- `P3`: Nice-to-have product extensions

## Active backlog

| ID | Priority | Area | Task | Definition of done |
|---|---|---|---|---|
| BL-001 | P0 | Scheduler | Enforce per-source `polling_minutes` and skip sources not due | Ingestion checks due time per source; skipped sources are logged with reason |
| BL-002 | P0 | Resilience | Add retry policy with exponential backoff per source step | Retry attempts and final result stored in `pipeline_logs` and surfaced in UI |
| BL-003 | P0 | Connectors | Wire `auth_json` into RSS/scrape/X connectors where applicable | Connector auth settings read from source row, validated, and documented |
| BL-004 | P0 | Scraping | Improve scrape extraction for `published_at`, author, and title fallback rules | At least 3 target sites parsed correctly in integration tests |
| BL-005 | P0 | Compliance | Add explicit robots/terms audit events per scrape domain | Every scrape run persists allow/deny decisions in logs |
| BL-006 | P1 | Dedup | Add language-aware dedup thresholds and Turkish embedding preset | `tr` mode uses tuned thresholds and optional Turkish embedding model |
| BL-007 | P1 | Enrichment | Upgrade key-fact extraction (who/what/when/where + numeric units) | Facts include normalized currency/energy/production units with tests |
| BL-008 | P1 | Ranking | Add configurable scoring weights by topic and source trust | Weights editable via config and reflected in run metadata |
| BL-009 | P1 | Post quality | Add citation coverage guard before saving daily post | Each bullet references at least one selected source URL |
| BL-010 | P1 | UI | Add cluster review actions (set primary, mark false duplicate) | User can adjust cluster from dashboard and pipeline respects manual overrides |
| BL-011 | P2 | Data model | Add Alembic migrations and baseline revision | `alembic upgrade head` creates schema end-to-end |
| BL-013 | P2 | Observability | Add metrics endpoint (`/metrics`) for run durations and error rates | Prometheus-style metrics available and documented |
| BL-014 | P2 | Operations | Add backup/restore scripts for SQLite and Postgres | Scripts verified in CI smoke jobs |
| BL-015 | P2 | Testing | Add end-to-end pipeline tests with mocked connectors | CI includes deterministic E2E test covering full pipeline path |
| BL-016 | P3 | Delivery | Add outbound publishing targets (Slack/email/webhook) | Daily post can be sent to at least one target with retry/audit |
| BL-017 | P2 | Security | Move secret storage from `.env` to encrypted/local keychain option | UI/API supports secure secret backend with migration path from `.env` |
| BL-018 | P3 | Content | Add optional bilingual output mode (`tr` + `en`) | Single run can generate two language variants from same selected items |

## Completed recently

| ID | Date | Summary |
|---|---|---|
| DONE-001 | 2026-02-10 | MVP implemented: ingestion, enrichment, dedup, ranking, daily post, persistence, API, Streamlit |
| DONE-002 | 2026-02-10 | Turkish post path added with `output_language=tr` support |
| DONE-003 | 2026-02-10 | HuggingFace provider support added (`LLM_PROVIDER=huggingface`) |
| DONE-004 | 2026-02-10 | Implemented source polling-window enforcement and source-level retry/backoff in ingestion |
| DONE-005 | 2026-02-10 | Wired source `auth_json` into RSS/scrape/X connectors |
| DONE-006 | 2026-02-10 | Added production container profile (`docker-compose.prod.yml`) and Kubernetes deployment manifests |
| DONE-007 | 2026-02-10 | Added paginated APIs for articles/runs/logs and dashboard pagination support |
| DONE-008 | 2026-02-10 | Added source health API/dashboard view and improved scrape metadata extraction (author/published date selectors) |
| DONE-009 | 2026-02-10 | Added optional Grok web-search source connector (`source_type=grok`) for AV/Vehicle Software/BMS/Battery/SDV/EV discovery |
| DONE-010 | 2026-02-10 | Added System Observability + Config & Secrets interface (charts, recent system logs, config editing, masked secret management) |
| DONE-011 | 2026-02-10 | Added system admin API endpoints (`/system/config`, `/system/secrets`, `/system/metrics`, `/system/logs/recent`) and scheduler reload on schedule config updates |
| DONE-012 | 2026-02-10 | Updated ranking priority to `Tesla > Hypercars > NVIDIA > Openpilot > BYD > AV > Vehicle Software > BMS > Battery > SDV > EV > Other` with tests |
| DONE-013 | 2026-02-10 | Added dashboard live log-tail mode with pause/resume and configurable refresh interval in Observability tab |
| DONE-014 | 2026-02-10 | Added pipeline step-level error recovery retries with persisted recovery events in run summary/logs |
| DONE-015 | 2026-02-10 | Added recovery observability endpoint (`/system/recovery`) and dashboard recovery metrics/cards/charts |
| DONE-016 | 2026-02-10 | Added recovery-focused test coverage for step retry behavior and recovery metrics aggregation |
| DONE-017 | 2026-02-10 | Added manual run recovery endpoint (`POST /pipeline/runs/{run_id}/recover`) and dashboard recover action |
| DONE-018 | 2026-02-10 | Upgraded CI/CD (python matrix quality + principles verification + compose smoke + multi-arch release images) and added operations docs (`PRINCIPLES`, `RUNBOOK`, `CI_CD`) |
| DONE-019 | 2026-02-10 | Hardened dashboard backend recovery flow: localhost normalization/fallback, local API start helper with diagnostics, graceful `Backend Required` state, and startup troubleshooting docs |

## Suggested execution order
1. BL-001, BL-002, BL-003, BL-004, BL-005
2. BL-006, BL-007, BL-008, BL-009, BL-010
3. BL-011, BL-013, BL-014, BL-015, BL-017
4. BL-016, BL-018
