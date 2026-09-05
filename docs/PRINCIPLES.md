# Engineering Principles

This project follows practical, testable principles for local-first operation.

## 1) Local-first by default
- Runs on developer machines without cloud dependencies.
- Uses a local MongoDB replica set by default so transactions and the outbox have
  the same semantics locally and in deployment.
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
- Release packaging publishes multi-arch images to GHCR; it is not an environment
  deployment. Each platform is built once and pushed by digest; the assembled
  digest is scanned on AMD64 and ARM64, ARM64-smoked, provenance-attested,
  keylessly signed, verified, and only then promoted. A commit SHA identifies
  source and a registry digest identifies immutable image content.
  Release/SHA-shaped/`latest` tags are mutable registry concepts and never
  deployment pins; the release workflow additionally refuses to overwrite its
  release/SHA locators with different content.
- Repository hygiene enforces Node-only artifacts (no Python sources/caches/virtualenvs).

## 6) Domain ownership and integration

- A bounded context owns its aggregates, invariants, persistence, commands, and
  public events. Another context cannot import its repositories or mutate its
  collections.
- Event delivery, model providers, observability, caches, and projections are
  platform mechanisms; none is business authority.
- Aggregate state and required outbox events commit in one local transaction.
  Cross-context workflows use idempotent commands/events and reconciliation, not
  a distributed transaction or an exactly-once claim.
- Transport DTOs, UI serializers, provider payloads, Mongoose documents, and
  domain types remain distinct boundary representations.
- A runtime or service extraction requires workload evidence and an ADR covering
  ownership, data migration, compatibility, failure recovery, rollback, and cost.

## 7) Development guardrail: secrets recipe
Use this recipe for all credentials and sensitive values:

1. Define only non-secret defaults in `.env.example`.
2. Do not store real secrets in local `.env`. Manage secrets via runtime API (`/system/secrets`) and store them masked in the DB; never in source or env files.
3. Protect secret/config APIs with internal auth:
   - `SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH=true`
   - short-lived JWT with DB-backed token lifecycle (`jti`, revoke, expiry)
   - private-network restriction for internal routes where enabled
4. Never print secrets in logs; only log key names/metadata.
5. Never return secret plaintext from secret list/read APIs; return masked/redacted values only.
6. Rotate immediately if a token/key is exposed (chat, commit, CI log, screenshot, issue).
7. Revoke old tokens after rotation and confirm dependent services recover.
8. Enforce scanning and prevention in CI:
   - gitleaks must pass
   - principles verification must pass (`node scripts/verify_principles.mjs`)
   - dependency guardrail verification must pass (`node scripts/check_dependency_guardrails.mjs`)
     - allowlist + forbidden packages + dependency inventory + MongoDB/messaging policy checks
   - architecture boundary verification must pass (`node scripts/check_architecture_boundaries.mjs`)
   - boundary checklist verification must pass (`node scripts/check_boundary_checklist.mjs`)
   - DDD/Hex anti-pattern verification must pass (`node scripts/check_ddd_hex_guardrails.mjs`)
   - documentation and diagram parity must pass (`node scripts/check_docs_integrity.mjs`)
9. Keep production secrets out of developer machines when possible; use least privilege and short TTLs.
10. If unsure whether data is secret, treat it as secret until reviewed.

## Automated verification
- Run locally: `node scripts/verify_principles.mjs`
- Strict migration guardrails (CI/release parity): `node scripts/check_migration_guardrails.mjs`
- Local development mode (non-blocking for local `.env`): `node scripts/check_migration_guardrails.mjs --allow-local-env`
- Run dependency guardrails locally: `node scripts/check_dependency_guardrails.mjs`
- Run architecture boundary guardrails locally: `node scripts/check_architecture_boundaries.mjs`
- Run boundary checklist locally: `node scripts/check_boundary_checklist.mjs`
- Run DDD/Hex anti-pattern guardrails locally: `node scripts/check_ddd_hex_guardrails.mjs`
- Run documentation/diagram guardrails locally: `node scripts/check_docs_integrity.mjs`
- CI also runs this check in `.github/workflows/ci.yml`.
