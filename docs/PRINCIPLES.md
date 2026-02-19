# Engineering Principles

This project follows practical, testable principles for local-first operation.

## 1) Local-first by default
- Runs on developer machines without cloud dependencies.
- Uses SQLite by default.
- Exposes both API and dashboard for local operation.

## 2) Compliance-first collection
- Uses polite `USER_AGENT`.
- Honors `robots.txt` during scraping.
- Does not bypass paywalls or authentication.
- Treats unavailable X/Twitter API as an unconfigured connector.

## 3) Resilience and recovery
- Source connector retries with exponential backoff.
- Step-level pipeline retries for key stages:
  ingestion, normalization, enrichment, dedup, post-generation.
- Recovery events are logged and persisted in run summaries.

## 4) Observability and auditability
- Structured run logs are persisted in the database.
- Dashboard includes run logs, source health, recovery metrics, and live log tail.
- APIs expose metrics and recovery telemetry.

## 5) Reproducible delivery
- CI validates principles, compiles code, runs tests, and smoke-tests Docker Compose.
- Release workflow publishes multi-arch images to GHCR.
- Repository hygiene enforces Node-only artifacts (no Python sources/caches/virtualenvs).

## Automated verification
- Run locally: `node scripts/verify_principles.mjs`
- CI also runs this check in `.github/workflows/ci.yml`.
