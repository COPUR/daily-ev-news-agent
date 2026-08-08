# CI/CD

Node.js is the only supported runtime in CI/CD.

## CI workflow
File: `.github/workflows/ci.yml`

Triggers:
- Push to `master`/`main`
- Pull requests
- Manual (`workflow_dispatch`)

Stages:
1. **Quality (Node 24)**
   - Install Node dependencies (`npm ci`) with npm cache
   - `node ../scripts/check_branch_naming.mjs` (enforces branch naming convention)
   - `node ../scripts/check_repo_hygiene.mjs` (anonymity + security literal leak guard)
   - `node ../scripts/verify_principles.mjs`
   - `node ../scripts/check_dependency_guardrails.mjs` (allowlist + inventory + MongoDB/messaging policy)
   - `node ../scripts/check_architecture_boundaries.mjs`
   - `node ../scripts/check_boundary_checklist.mjs`
   - `node ../scripts/check_ddd_hex_guardrails.mjs`
   - `npm run docs:guardrails` (Markdown links, route catalogue, active storage terminology, PlantUML source/render parity)
   - `npm run observability:guardrails` (pinned Helm lint/render, deprecated chart rejection, telemetry redaction and plaintext credential checks)
   - `npm run storage:guardrails`
   - `npm run mongo:distribution-policy`
   - start MongoDB 8 and initialize replica set `rs0`
   - `npm run mongo:indexes`
   - `npm run mongo:reconcile`
   - `npm run mongo:query-plans`
   - `npm run mongo:distribution-readiness`
   - `npm test`
   - `npm run test:tdd:services` (service-level TDD/coverage guards)
   - `npm run build`
   - UAT workflow smoke:
     - starts local LLM mock (`node scripts/mock-local-llm.mjs`)
     - starts app (`npm run start`)
     - disables existing sources for deterministic pipeline timing
     - runs `npm run test:uat`
2. **Docker Build**
   - Build Node image from `./nodejs/Dockerfile`
3. **Compose Smoke**
   - Start root compose stack
   - Verify `GET /health`
   - Verify dashboard route `/dashboard/`
   - Tear down stack

## Release workflow
File: `.github/workflows/release-images.yml`

Triggers:
- Tag push `v*`
- Manual (`workflow_dispatch`)

Behavior:
- Logs in to GHCR
- Builds and pushes multi-arch Node image (`linux/amd64`, `linux/arm64`)
- Pushes tags:
  - release tag ref
  - commit SHA
  - `latest`

Image:
- `ghcr.io/<owner>/daily-ev-news-agent-node`

## Local equivalents
- `node scripts/check_branch_naming.mjs <branch-name>`
- `node scripts/check_repo_hygiene.mjs`
- `make verify-principles`
- `make verify-migration` (strict; CI/release parity)
- `make verify-migration-local` (developer mode; allows populated local `.env`)
- `make verify-dependencies`
- `make verify-architecture`
- `make verify-boundary-checklist`
- `make verify-ddd-hex`
- `make test`
- `make build`
- `make ci-local`
- `make compose-smoke`
- `cd nodejs && npm run arch:guardrails`
- `cd nodejs && npm run deps:guardrails`
- `cd nodejs && npm run boundary:checklist`
- `cd nodejs && npm run ddd:guardrails`
- `cd nodejs && npm run test:node-only`
- `cd nodejs && npm run test:tdd:services`
- `cd nodejs && npm run storage:guardrails`
- `cd nodejs && npm run docs:guardrails`
- `cd nodejs && npm run observability:guardrails`
- `plantuml -checkonly nodejs/docs/diagrams/*.puml`
- `plantuml -tsvg -o rendered nodejs/docs/diagrams/*.puml`
- `cd nodejs && npm run mongo:distribution-policy`
- `cd nodejs && npm run mongo:indexes`
- `cd nodejs && npm run mongo:reconcile`
- `cd nodejs && npm run mongo:query-plans`
- `cd nodejs && npm run mongo:distribution-readiness`
- `cd nodejs && npm run test:uat`

## Branch naming standard
Allowed exact branches:
- `main`
- `master`
- `develop`

Allowed prefixes:
- `feature/<slug>`
- `bugfix/<slug>`
- `hotfix/<slug>`
- `release/<slug>`
- `chore/<slug>`
- `docs/<slug>`
- `refactor/<slug>`
- `test/<slug>`
- `codex/<slug>`
- `dependabot/<slug>`

Slug format:
- lowercase segments, numbers allowed, separators: `.`, `_`, `-`, `/`
- example: `feature/dedup-ai-deterministic-judge`
