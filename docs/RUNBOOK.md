# Runbook: Start and Operate

## Prerequisites
- Python 3.11+ (3.11 or 3.12 recommended)
- Docker + Docker Compose (optional, for container mode)

## Local start (without Docker)
1. `python3.11 -m venv .venv`
2. `source .venv/bin/activate` (Windows: `.venv\Scripts\activate`)
3. `pip install -r requirements.txt`
4. `cp .env.example .env`
5. `python scripts/seed_sources.py`
6. Start API:
   - `uvicorn app.api.main:app --host 0.0.0.0 --port 8000`
7. Start dashboard (new terminal):
   - `streamlit run app/dashboard/streamlit_app.py`

## Local start (Docker)
1. `cp .env.example .env`
2. `docker compose up --build`

## Verify system health
- API health: `curl http://localhost:8000/health`
- API docs: `http://localhost:8000/docs`
- Dashboard: `http://localhost:8501`

## Troubleshooting backend connectivity
If dashboard shows:
- `Backend unavailable`
- `HTTPConnectionPool(... localhost:8000 ...) connection refused`

Use this sequence:
1. Confirm API base URL in `.env`:
   - `API_BASE_URL=http://127.0.0.1:8000`
2. Start API:
   - `make run-api`
3. In another terminal, start dashboard:
   - `make run-dashboard`
4. Validate API:
   - `curl http://127.0.0.1:8000/health`

Dashboard recovery behavior:
- For local API URLs, sidebar can auto-attempt API startup and has a **Start Local API** button.
- If startup fails, inspect `.runtime/api.log` (also visible in dashboard log tail expander).
- Dashboard stops rendering API-dependent tabs until backend becomes healthy.

## Run pipeline manually
- API:
  - `curl -X POST http://localhost:8000/pipeline/run -H 'Content-Type: application/json' -d '{"force_post":false}'`
- Dashboard:
  - Overview tab -> **Run Pipeline Now**

## Recover a failed run
- API:
  - `curl -X POST http://localhost:8000/pipeline/runs/<run_id>/recover`
- Dashboard:
  - Logs & Audit tab -> select run -> **Recover Selected Run**

## Operational checks
- Principles check: `python scripts/verify_principles.py`
- Full local CI pass: `make ci-local`
- Compose smoke: `make compose-smoke`

## Stop services
- Local terminals: `Ctrl+C`
- Docker: `docker compose down`
