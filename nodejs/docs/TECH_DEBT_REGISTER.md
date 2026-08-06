# Technical Debt Register

Last reviewed: 2026-08-06

This register tracks active technical debt with explicit runtime evidence and measurable exit criteria.

## 1) Log-Driven Debt Items

| Debt ID | Priority | Evidence (log artifact) | Debt description | Exit criteria | Status |
| --- | --- | --- | --- | --- | --- |
| TD-LOG-001 | P0 | `nodejs/.runtime/log-traces/pipeline-run-d59358ef-1d57-445c-bf3f-d6899851629e-full.tsv` (`2026-02-25 18:46:06` and `18:47:40`, `article_blocked:*status:403`) | OpenAI web scraping sources are frequently blocked (`403`), causing zero-ingestion runs for OpenAI feeds. | OpenAI ingestion path uses resilient feed/API fallback; blocked page fetches no longer produce sustained zero-ingestion over 3 consecutive runs. | Open |
| TD-LOG-002 | P1 | same pipeline run trace (`signalRejectedCount` spikes for `NotATeslaApp`, `Tesla Oracle`, `NVIDIA Newsroom`) | `minSignalScore=2.5` and current term packs create false-negative filtering for relevant EV/AI articles. | Adaptive/source-calibrated thresholds plus pack tuning; rejection ratio on these sources reduced without topic drift regression. | Open |
| TD-LOG-003 | P1 | Historical `runtime_secrets_hydration_skipped_missing_master_key` trace | Startup previously allowed secret hydration failure without a deterministic readiness failure. | Readiness fails when persisted encrypted secrets cannot be decrypted without the master key. | Closed |
| TD-LOG-004 | P1 | Historical `event_outbox_dispatcher_disabled` trace | Disabled outbox dispatch previously lacked environment-sensitive severity. | Development warns; production readiness fails and logs an error when dispatch is disabled. | Closed |
| TD-LOG-005 | P2 | pipeline trace entries showing `ingested:0` for multiple sources in-window | Source degradation detection is weak for repeated zero-ingestion outcomes. | Source reliability monitor flags repeated zero-ingestion streaks with reason categories and dashboard visibility. | Open |
| TD-X-001 | P1 | `posted_news.status=uncertain` after an ambiguous X create timeout | X create API has no application idempotency key; automatic retry could duplicate a post. | Add operator reconciliation against X account history, then resolve the row to `posted` or safely retryable `failed` with audit. | Open |

## 2) Notes

1. Debt IDs map to backlog IDs in `BACKLOG.md` (`LOG-REL-*`) for execution tracking.
2. This register is intentionally evidence-first: each debt item should cite concrete log artifacts.
