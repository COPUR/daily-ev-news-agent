# CI/CD Guide (Node Runtime)

This document describes CI/CD for the Node runtime.

Last updated: 2026-03-15

## 1) Workflows

### 1.1 CI

File:
- `$REPO_ROOT/.github/workflows/ci.yml`

Triggers:
- push to `main`/`master`
- pull requests
- manual dispatch

Jobs:
1. `quality`
   - `node ../scripts/check_branch_naming.mjs` (branch naming guardrail)
   - `node ../scripts/check_repo_hygiene.mjs` (anonymity + security literal guardrail)
   - `node ../scripts/verify_principles.mjs`
   - `node ../scripts/check_dependency_guardrails.mjs` (allowlist + inventory + NoSQL/messaging policy)
   - `node ../scripts/check_architecture_boundaries.mjs`
   - `node ../scripts/check_boundary_checklist.mjs`
   - `node ../scripts/check_ddd_hex_guardrails.mjs`
   - `npm run prisma:generate`
   - `npm run prisma:push`
   - `npm run migrate:nosql:smoke -- --dedup-run-id=dedup_legacy_sql_bootstrap_ci`
   - `npm test`
   - `npm run test:tdd:services` (service-level TDD/coverage guards)
   - `npm run build`
   - UAT workflow smoke (`npm run test:uat`) against local app + local LLM mock
   - sources are disabled before UAT in CI to keep pipeline timing deterministic
   - runtime logs/reports are uploaded as CI artifacts for faster failure triage
2. `eventing-smoke`
   - boots local Kafka via `npm run eventing:kafka:up`
   - runs `npm run eventing:init` in strict policy mode
   - validates status/topics via `npm run eventing:kafka:status` and `npm run eventing:kafka:topics`
   - uploads outbox snapshot artifact (`.runtime/eventing_engine.json`)
3. `docker-build`
   - builds Node image from `nodejs/Dockerfile`
4. `compose-smoke`
   - starts root compose stack and checks `/health` and `/dashboard/`

Operational detail:
- CI jobs use explicit `timeout-minutes` to prevent hung runners.

### 1.2 Release Images

File:
- `$REPO_ROOT/.github/workflows/release-images.yml`

Behavior:
- builds and pushes `ghcr.io/<owner>/daily-ev-news-agent-node`
- publishes `linux/amd64` and `linux/arm64`
- tags with release ref, SHA, and `latest`
- publishes SBOM + provenance attestations via Buildx

### 1.3 Secret Scan

File:
- `$REPO_ROOT/.github/workflows/secret-scan.yml`

Behavior:
- runs on push/PR/manual dispatch
- runs on weekly schedule (`Monday 03:00 UTC`)
- executes Gitleaks with repo config (`.gitleaks.toml`)

## 2) Local CI Parity

From `$REPO_ROOT/nodejs`:

```bash
npm ci
npm run deps:guardrails
npm run arch:guardrails
npm run boundary:checklist
npm run ddd:guardrails
npm run test:tdd:services
npm run prisma:generate
npm run prisma:push
npm run migrate:nosql:smoke
npm run eventing:kafka:up
npm run eventing:init
npm run eventing:kafka:topics
npm run eventing:kafka:down
npm test
npm run build
npm run test:uat
```

From repo root:

```bash
node scripts/check_branch_naming.mjs <branch-name>
node scripts/check_repo_hygiene.mjs
make verify-principles
make verify-migration
make verify-migration-local
make ci-local
make compose-smoke
```

Notes:
- `make verify-migration` is strict and should match CI/release behavior.
- `make verify-migration-local` allows populated local `.env` files for developer workflows.

## 3) Branch naming convention

Allowed exact branch names:
- `main`
- `master`
- `develop`

Allowed prefixes:
- `feature/`
- `bugfix/`
- `hotfix/`
- `release/`
- `chore/`
- `docs/`
- `refactor/`
- `test/`
- `codex/`
- `dependabot/`

Suffix rule:
- lowercase slug segments with `a-z`, `0-9`, `.`, `_`, `-`, `/`
