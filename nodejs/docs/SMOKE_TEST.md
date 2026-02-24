# Smoke Test and Required Repo Updates

This document records the latest manual smoke run and the operational updates required after pulling recent changes.

## Latest Smoke Run

- Date (UTC): `2026-02-20`
- Branch: `codex/2026-trend-signal-enhancements`
- Scope:
  - Prisma client/schema sync
  - Build
  - Targeted tests
  - Runtime API and dashboard route checks

Commands executed from `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs`:

```bash
npm run prisma:generate
npm run prisma:push
npm run build
npm run test -- tests/localLlmCompatibility.test.ts tests/scrapeConnectorFallback.test.ts
APP_PORT=18080 npm run start
```

Runtime checks (while app is running):

- `GET /health` => `200`
- `GET /dashboard/` => `200`
- Dashboard HTML asset refs use proxy-safe relative paths:
  - `./style.css`
  - `./app.js`
- `GET /articles/109` => `200`
- `POST /local-llm/prompt` => `500` with `ECONNREFUSED 127.0.0.1:8081` (expected when local model server is not running)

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
