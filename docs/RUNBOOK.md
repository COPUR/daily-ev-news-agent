# Runbook: Start and Operate (Node.js)

Primary runtime is `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs`.

## Prerequisites
- Node.js 20+
- Docker + Docker Compose (optional)

## Local start (without Docker)
1. `cd /Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs`
2. `cp .env.example .env`
3. `npm install`
4. `npm run prisma:generate`
5. `npm run prisma:push`
6. `npm run seed`
7. `npm run dev`

## Local start (Docker)
1. `cp nodejs/.env.example nodejs/.env`
2. `docker compose up --build`

## Cluster start (Docker, separate app + Gemma LLM)
1. Ensure GGUF exists:
   `nodejs/.runtime/models/ytu-ce-cosmos/Turkish-Gemma-9b-T1/gguf/model-q4_k_m.gguf`
2. `./scripts/cluster-up.sh`
3. Stop with `./scripts/cluster-down.sh`

## Verify system health
- API health: `curl http://localhost:8000/health`
- API verbose health: `curl http://localhost:8000/health/verbose`
- Dashboard: `http://localhost:8000/dashboard/`

## Run pipeline manually
- API:
  - `curl -X POST http://localhost:8000/pipeline/run -H 'Content-Type: application/json' -d '{"forcePost":false}'`
  - `curl -X POST http://localhost:8000/pipeline/run/async -H 'Content-Type: application/json' -d '{"forcePost":false,"outputLanguage":"tr"}'`
- CLI:
  - `cd /Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs && npm run run:pipeline`

## Recover a failed run
- API:
  - `curl -X POST http://localhost:8000/pipeline/runs/<run_id>/recover`

## Operational checks
- Principles check: `node scripts/verify_principles.mjs`
- Node-only guard + coverage gate: `cd nodejs && npm run test:node-only`
- Workflow UAT suite: `cd nodejs && npm run test:uat`
- Full local CI pass: `make ci-local`
- Compose smoke: `make compose-smoke`

## Stop services
- Local process: `Ctrl+C`
- Docker: `docker compose down`
- Cluster: `./scripts/cluster-down.sh`
