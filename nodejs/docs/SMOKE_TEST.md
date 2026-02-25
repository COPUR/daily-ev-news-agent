# Smoke Test and Required Repo Updates

This document records the latest manual smoke run and the operational updates required after pulling recent changes.

## Latest Smoke Run

- Date (UTC): `2026-02-25`
- Branch: `master`
- Scope:
  - Docker compose smoke
  - Full regression tests
  - Automated UAT workflow suite
  - Runtime API and dashboard route checks

### Results Summary

- Compose smoke (`make compose-smoke`): `FAILED` on this host because Docker daemon was unavailable (`/var/run/docker.sock` not reachable).
- Regression:
  - `npm test` => `127 passed`, `1 skipped`
  - `npm run test:node-only` => `5 passed`, coverage `100%`
- UAT (`npm run test:uat` against live local app):
  - `pass=8`, `warn=1`, `fail=0`, `skip=2`
  - report: `nodejs/.runtime/uat-workflows-report.json`
- Runtime smoke checks:
  - `GET /health` => `200`
  - `GET /health/verbose?probe=false` => `200`
  - `GET /dashboard/` => `200`

### Commands Used

From `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs`:

```bash
npm test
npm run test:node-only
node scripts/mock-local-llm.mjs
SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH=false INTERNAL_AUTH_JWT_SECRET='uat_internal_auth_secret_12345678901234567890' \
LOCAL_LLM_BASE_URL=http://127.0.0.1:8081 LOCAL_LLM_MODEL=local-model \
OLLAMA_BASE_URL=http://127.0.0.1:8081 OLLAMA_MODEL=local-model \
npm run dev
npm run test:uat
```

Operational note for deterministic UAT pipeline timing:
- existing sources were snapshotted, temporarily disabled, and restored after UAT (state file: `nodejs/.runtime/uat-source-state.json` during run).

## Necessary Repo Updates

### 1) Apply DB schema updates after pull

Run:

```bash
npm run prisma:push
```

Reason:
- prevents runtime errors from schema drift (missing columns in local SQLite).

### 2) Seed new source definitions

Run:

```bash
npm run seed
```

Reason:
- includes newly added source:
  - `Automobilwoche (Scrape)` in `prisma/seed.ts`.

### 3) Keep Gitpod dashboard routing proxy-safe

Already implemented:
- `public/dashboard/app.js`
  - API base resolves from current path prefix (works with `/proxy/<port>/...` URLs).
- `public/dashboard/index.html`
  - dashboard asset refs are relative (`./style.css`, `./app.js`).

Operational note:
- if UI shows `Environment not found`, open the active workspace URL and hard-refresh.

### 4) Local LLM availability

If using Local LLM tab/prompt endpoints:
- ensure a server is reachable at `LOCAL_LLM_BASE_URL` (current `.env` uses `http://127.0.0.1:8081`), or
- update `.env` to the correct endpoint/model.

Without a reachable local model server, `/local-llm/prompt` will return `500` by design.

## Quick Post-Pull Checklist

```bash
npm install
npm run prisma:push
npm run seed
npm run build
npm run start
curl http://127.0.0.1:8000/health
curl http://127.0.0.1:8000/dashboard/
```
