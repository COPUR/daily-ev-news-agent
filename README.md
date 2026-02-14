# Daily EV News Agent

Primary runtime is now **Node.js** (`/nodejs`) with a local web dashboard and API.

## Current status
- Node.js stack is the active implementation target.
- Legacy Python stack still exists in `/app` for fallback/reference during migration.

## Compliance defaults
- Respect `robots.txt` and site terms. Use a polite `USER_AGENT` and rate limiting (`REQUEST_RATE_LIMIT_SECONDS`).
- Do not bypass paywalls or authentication.
- X/Twitter ingestion and posting use the official API. If tokens are not configured, the connector is disabled and surfaced as unconfigured in `/health/verbose`.
- Never hardcode secrets in code or commit them. Use `.env` locally or the dashboard "Config & Secrets" panel (values are masked when listed).

## Local run (without Docker)

```bash
cd /Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs
cp .env.example .env
npm install
npm run prisma:generate
npm run prisma:push
npm run seed
npm run dev
```

Open:
- API health: [http://localhost:8000/health](http://localhost:8000/health)
- Dashboard: [http://localhost:8000/dashboard/](http://localhost:8000/dashboard/)

## Local run (Docker)

```bash
cd /Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs
cp .env.example .env
docker compose up --build
```

## What the Node implementation provides
- Multi-source ingestion: RSS, scrape (HTML/optional JS), X API, Grok-based discovery.
- Enrichment: full-text extraction, fact extraction, optional related links (Serper).
- Dedup/clustering with URL normalization + title + SimHash + embedding similarity.
- Ranking priority:
  `Tesla > Hypercars > NVIDIA > Openpilot > BYD > AV > Vehicle Software > BMS > Battery > SDV > EV > Other`.
- Exactly one daily post per day (Markdown + plain text, `en`/`tr`).
- Newsletter document lifecycle in local NoSQL:
  document-level `draft -> authorized -> posted` (+ `manual_posted`, `deleted`),
  with per-language variant flow `draft -> preauth -> authorized -> posted`.
- Dashboard pages for sources, history, observability/charts, logs, and runtime config/secrets.

## CI/CD
- GitHub Actions workflows:
  - `CI Node`: installs Node deps, runs Prisma generate/push (SQLite), runs `npm test` and `npm run build`, and validates Docker build for the Node app.
  - `CI`: legacy Python workflow for `/app` (principles verification + pytest + Docker compose smoke).
  - `Secret Scan`: gitleaks scanning.
- Note: CI Node sets `DATABASE_URL` to an ephemeral SQLite file so Prisma commands work without secrets.

## Migration documents
- Node docs index: `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/README.md`
- Node architecture and UML: `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/ARCHITECTURE_UML.md`
- Node integration map: `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/INTEGRATION_MAP.md`
- Node dependency map: `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/DEPENDENCY_MAP.md`
- Node implementation documentation: `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/IMPLEMENTATION_DOCUMENTATION.md`
- Node data journey: `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/DATA_JOURNEY.md`
- Node runtime operations: `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/RUNTIME_OPERATIONS.md`
- Node deployment guide: `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/DEPLOYMENT_GUIDE.md`
- Node CI/CD guide: `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/CI_CD.md`
- Roadmap: `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/NODE_MIGRATION_ROADMAP.md`
- Plan: `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/NODE_MIGRATION_PLAN.md`
- Node runbook: `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/README.md`

## If you previously ran Streamlit
If you see Streamlit backend errors (`localhost:8000` connection refused), switch to the Node dashboard:
- Start Node API/server with `npm run dev` in `/nodejs`
- Open `http://localhost:8000/dashboard/`

## Legacy Python notes
Legacy docs are still available:
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/RUNBOOK.md`
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/CI_CD.md`
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/docs/PRINCIPLES.md`
