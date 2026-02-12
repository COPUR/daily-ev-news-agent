# Runbook: Start and Operate

> Legacy Python runbook. Active Node.js runbook is `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/README.md`.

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
  - `curl -X POST http://localhost:8000/pipeline/run/async -H 'Content-Type: application/json' -d '{"force_post":false,"output_language":"tr"}'`
- Dashboard:
  - Overview tab -> **Run Pipeline Now** (async/non-blocking)

Long-running Turkish runs (`output_language=tr`) can exceed short HTTP timeouts when models are warming up; prefer the async trigger and monitor status in **Logs & Audit**.

## Newsletter preview and status lifecycle
1. Run a pipeline job to generate/update today’s draft document:
   - `curl -X POST http://localhost:8000/pipeline/run/async -H 'Content-Type: application/json' -d '{"force_post":true,"output_language":"en"}'`
2. Fetch latest draft:
   - `curl http://localhost:8000/newsletter/documents/latest`
3. Save edited draft:
   - `curl -X POST http://localhost:8000/newsletter/documents/<document_id>/save-draft -H 'Content-Type: application/json' -d '{"collection_id":"collection-YYYY-MM-DD","language":"en","headline":"...","content_markdown":"...","content_text":"...","tone":"analytical","context_level":"standard"}'`
4. Refine/convert with chatbot (`en` <-> `tr`):
   - `curl -X POST http://localhost:8000/newsletter/documents/<document_id>/refine -H 'Content-Type: application/json' -d '{"collection_id":"collection-YYYY-MM-DD","source_language":"en","target_language":"tr","tone":"technical","context_level":"brief","user_instruction":"Keep concise and factual"}'`
5. Accept and authorize:
   - `curl -X POST http://localhost:8000/newsletter/documents/<document_id>/authorize -H 'Content-Type: application/json' -d '{"note":"accepted by editor"}'`
6. Publish to X (requires configured X secrets):
   - `curl -X POST http://localhost:8000/newsletter/documents/<document_id>/post-to-x -H 'Content-Type: application/json' -d '{"collection_id":"collection-YYYY-MM-DD","language":"tr"}'`
7. Alternative user-driven outcomes:
   - Manual external publish marker: `POST /newsletter/documents/<id>/manual-posted`
   - Keep as draft for later: use `save-draft`
   - Delete draft/news collections: `POST /newsletter/documents/<id>/delete`
8. Review version history and rollback if needed:
   - `curl "http://localhost:8000/newsletter/documents/<document_id>/versions?collection_id=collection-YYYY-MM-DD&language=en&limit=20&offset=0"`
   - `curl -X POST http://localhost:8000/newsletter/documents/<document_id>/rollback -H 'Content-Type: application/json' -d '{"version_id":"<version_id>","note":"restore prior tone"}'`

Lifecycle states:
- `draft` -> `authorized` -> `posted`
- Alternative states: `manual_posted`, `deleted`

X publish verification:
- System marks `posted` only after tweet creation succeeds and verification returns the created tweet id.
- Missing X credentials returns a clear configuration error and keeps document state unchanged.

## Multilingual scraping notes
- Supported scraping languages are configured with `SUPPORTED_SCRAPE_LANGUAGES_CSV` in `.env`.
- Connectors do not hard-block non-English content; extracted language is inferred during enrichment when available.
- Current preview/editor language conversion supports `en` and `tr`.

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
