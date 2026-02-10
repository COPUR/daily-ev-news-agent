# Daily EV News Agent (Local-First)

A local-first EV news pipeline that ingests RSS/scrape/X sources, enriches stories, deduplicates and clusters overlap, ranks impact, and generates exactly one daily EV post (Markdown + plain text) with citations.

Planning docs:
- `BACKLOG.md`
- `ROADMAP.md`

Operational docs:
- `docs/PRINCIPLES.md`
- `docs/RUNBOOK.md`
- `docs/CI_CD.md`

## Why this stack
- **Backend**: FastAPI (API + scheduler + pipeline orchestration)
- **Dashboard**: Streamlit (fast local CRUD/audit workflows)
- **DB**: SQLite by default, optional Postgres via `DATABASE_URL`
- **ORM**: SQLAlchemy 2.0
- **Scheduler**: APScheduler daily UTC trigger + manual run API/UI action

## Pipeline
1. Ingestion (RSS, scrape, X, Grok web-search)
2. Extraction (fetch full text)
3. Normalization (URL/domain canonicalization, topic seeds)
4. Enrichment (facts/entities + optional web search links)
5. Dedup/clustering (URL/title/SimHash/embedding)
6. Ranking (domain relevance + impact + recency)
7. Daily post generation (OpenAI/Ollama/HuggingFace/rule-based fallback)
8. Persistence (articles, clusters, run history, logs, post)
9. Dashboard/API

Additional source support:
- Optional Grok web-search source (`source_type=grok`) for AV/Vehicle Software/BMS/Battery/SDV/EV discovery.

Reliability behavior:
- Source-level polling window is enforced (`polling_minutes`)
- Source-level connector retries with exponential backoff
- Pipeline step-level recovery retries are applied for ingestion/normalization/enrichment/dedup/post-generation
- Retry history is persisted in run logs for audit

## Compliance defaults
- Uses a polite custom `USER_AGENT`
- Honors `robots.txt` for scraping
- Applies request rate limiting
- No paywall bypass or auth circumvention
- X connector uses official API and auto-disables if unconfigured

## Turkish context with ytu-ce-cosmos
Use `ytu-ce-cosmos` models for Turkish daily post generation and optional Turkish embedding similarity:

```bash
LLM_PROVIDER=huggingface
DAILY_POST_LANGUAGE=tr
HUGGINGFACE_MODEL_ID=ytu-ce-cosmos/turkish-gpt2-large-750m-instruct-v0.1
# optional for Turkish dedup semantics:
# EMBEDDING_MODEL_NAME=ytu-ce-cosmos/turkish-e5-large
```

Manual runs can override language with `POST /pipeline/run`:
```json
{
  "force_post": true,
  "output_language": "tr"
}
```

## Database schema (summary)
- `sources`: source config/auth + enabled/frequency + last fetched
- `raw_items`: raw ingested rows per run
- `articles`: normalized/enriched items with topic/status/fingerprints/embedding
- `dedup_clusters`: cluster container with primary article
- `related_links`: optional corroborating links from search API
- `daily_posts`: one post per day (unique `post_date`)
- `daily_post_items`: selected article mapping per post
- `pipeline_runs`: run status/counters/timing
- `pipeline_logs`: persisted per-step logs with payloads

Migration strategy (MVP): metadata-based auto-create (`Base.metadata.create_all`) in startup. For production evolution, add Alembic revisions while keeping these models as source-of-truth.

## Dedup strategy
Signals (in order):
- exact normalized URL
- title similarity (`difflib` ratio >= `0.88`)
- SimHash distance (`<= 8` bits)
- embedding cosine similarity (`>= 0.82`)

Primary item rule:
- prefer richer content length, then earlier publication

Pseudocode:
```text
for article in candidates_sorted_by_time:
  for cluster in existing_clusters:
    if exact_url_match(article, cluster.primary): link
    else if title_sim>=0.88 and simhash_dist<=10: link
    else if embedding_cosine>=0.82: link
  if no match: new cluster
  assign/refresh primary by quality
```

## Ranking strategy
Score per primary article (last 24h only):
- `topic_weight` (Tesla > Hypercars > NVIDIA > Openpilot > BYD > AV > Vehicle Software > BMS > Battery > SDV > EV > Other)
- `recency_score`
- `facts_richness` (numbers/entities extracted)
- `cluster_impact` (`log1p(cluster_size)`)

Top `N` selected where `N` is clamped to `3..7` (default `5`).

## API endpoints
- `GET /health`
- `GET /system/config`
- `PUT /system/config/{key}`
- `GET /system/secrets`
- `PUT /system/secrets/{key}`
- `DELETE /system/secrets/{key}`
- `GET /system/metrics?days=`
- `GET /system/recovery?days=`
- `GET /system/logs/recent?level=&limit=`
- `GET/POST /sources`
- `GET /sources/health?window=`
- `PUT /sources/{id}`
- `POST /sources/{id}/toggle?enabled=true|false`
- `DELETE /sources/{id}`
- `GET /articles?topic=&status=&search=&source_id=&limit=`
- `GET /articles/page?topic=&status=&search=&source_id=&limit=&offset=`
- `PATCH /articles/{id}/status`
- `GET /clusters/{id}`
- `POST /pipeline/run` (manual run, optional `output_language=en|tr`)
- `POST /pipeline/runs/{run_id}/recover` (manual recovery rerun using prior run context)
- `GET /pipeline/runs`
- `GET /pipeline/runs/page?limit=&offset=`
- `GET /pipeline/runs/{run_id}/logs`
- `GET /pipeline/runs/{run_id}/logs/page?level=&limit=&offset=`
- `GET /posts/latest`
- `GET /posts/{YYYY-MM-DD}`
- `GET /stats`

## Streamlit tabs
- **Overview**: run-now button, run history, stats, latest daily post, language selector (`en`/`tr`)
- **Sources**: add/edit/enable/disable/delete source records
- **News History**: paginated filter/search, inspect facts, mark ignored, inspect cluster
- **Observability**: throughput charts, distribution charts, recovery metrics, recent system log observer with live tail mode
- **Config & Secrets**: edit runtime parameters and API keys from the UI
- **Logs & Audit**: paginated runs/logs, level filter, CSV export, and manual recovery action for selected run id

## Runtime config and secrets editing
- Config changes in **Config & Secrets** are persisted to `.env` through API endpoints.
- Schedule key updates (`DAILY_POST_HOUR_UTC`, `DAILY_POST_MINUTE_UTC`) trigger scheduler reload automatically.
- Secret values are masked in UI and never returned in full by the API.
- For non-scheduler runtime settings, restart API/dashboard to guarantee all modules pick up new values.
- If backend is down, sidebar shows **Start Local API** for local URLs.

## Troubleshooting: backend unavailable / connection refused
Symptoms:
- Dashboard shows `Backend unavailable` in sidebar.
- API calls fail with `HTTPConnectionPool(... localhost:8000 ...) connection refused`.

Checks:
1. Verify API endpoint in `.env`:
   - `API_BASE_URL=http://127.0.0.1:8000`
2. Start API first:
   - `make run-api`
3. Start dashboard in a second terminal:
   - `make run-dashboard`
4. Open health endpoint:
   - `http://127.0.0.1:8000/health`

Dashboard behavior:
- If API is unreachable, dashboard now shows a single **Backend Required** state and stops API-dependent tabs.
- For local URLs (`localhost`/`127.0.0.1`), sidebar can auto-attempt startup and provides **Start Local API**.
- Local API startup logs are tailed from `.runtime/api.log` in the dashboard.

## Quick start (recommended)
```bash
make install
cp .env.example .env
make seed
make run-api
```
In a second terminal:
```bash
make run-dashboard
```
Then open:
- API docs: http://localhost:8000/docs
- Dashboard: http://localhost:8501

## Local run (without Docker)
```bash
python3.11 -m venv .venv
source .venv/bin/activate  # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env
python scripts/seed_sources.py
uvicorn app.api.main:app --host 0.0.0.0 --port 8000
```
In a second terminal:
```bash
source .venv/bin/activate
streamlit run app/dashboard/streamlit_app.py
```

Open:
- API docs: http://localhost:8000/docs
- Dashboard: http://localhost:8501

## Local run (Docker)
```bash
cp .env.example .env
docker compose up --build
```
Open:
- API: http://localhost:8000
- Dashboard: http://localhost:8501

## Production container deployment

Run with Postgres and production compose profile:
```bash
cp .env.example .env
docker compose -f docker-compose.prod.yml up --build -d
```

Default ports:
- API: `8000`
- Dashboard: `8501`

Notes:
- `docker-compose.prod.yml` uses Postgres and sets `DATABASE_URL` automatically.
- Change default Postgres credentials before real deployment.

## Kubernetes deployment (prepared manifests)

Manifests are under `deploy/k8s`:
- `namespace.yaml`
- `configmap.yaml`
- `secret.example.yaml`
- `api-deployment.yaml` + `api-service.yaml`
- `dashboard-deployment.yaml` + `dashboard-service.yaml`
- `ingress.example.yaml`

Quick start:
```bash
kubectl apply -f deploy/k8s/namespace.yaml
kubectl apply -f deploy/k8s/configmap.yaml
# copy/edit secret.example.yaml to secret.yaml first
kubectl apply -f deploy/k8s/secret.yaml
kubectl apply -f deploy/k8s/api-deployment.yaml -f deploy/k8s/api-service.yaml
kubectl apply -f deploy/k8s/dashboard-deployment.yaml -f deploy/k8s/dashboard-service.yaml
```

If you use Ingress, customize and apply `deploy/k8s/ingress.example.yaml`.

## Add sources in dashboard
1. Open **Sources** tab.
2. Choose source type (`rss`, `scrape`, `x`, `grok`).
3. Provide JSON config.
4. Save.

Examples:
- RSS config: `{"url": "https://electrek.co/feed/"}`
- Scrape config:
  ```json
  {
    "base_url": "https://insideevs.com",
    "list_urls": ["https://insideevs.com/news/"],
    "article_link_selector": "a",
    "allowlist_patterns": ["/news/"],
    "js_render": false,
    "article_author_selector": ".author",
    "article_published_selector": "time",
    "article_published_attr": "datetime"
  }
  ```
- X config:
  ```json
  {
    "handle": "Tesla",
    "fetch_limit": 20,
    "last_seen_id": null
  }
  ```
- Grok config:
  ```json
  {
    "query": "latest AV, vehicle software, BMS, battery, SDV, and EV news",
    "max_items": 8,
    "model": "grok-4-0709"
  }
  ```

## One-off vs scheduled run
- One-off: click **Run Pipeline Now** in dashboard or `POST /pipeline/run`
- Recovery rerun: `POST /pipeline/runs/{run_id}/recover` or use **Recover Selected Run** in Logs & Audit
- Scheduled: APScheduler job runs daily at `DAILY_POST_HOUR_UTC:DAILY_POST_MINUTE_UTC` while API process is running

## Tests
```bash
pytest
```

## Useful commands
```bash
make test
make seed
make run-api
make run-dashboard
make docker-dev
make docker-prod
```

## CI/CD
- `.github/workflows/ci.yml`: python matrix quality checks, principles verification, compile checks, tests, docker builds, and compose smoke test.
- `.github/workflows/release-images.yml`: publishes multi-arch API and dashboard images to GHCR on `v*` tags (and manual dispatch).
- Local equivalents:
  - `make ci-local`
  - `make compose-smoke`

## Notes
- `sentence-transformers` is optional at runtime; if loading fails, the system falls back to a deterministic local embedding backend.
- SQLite is default for local-first usage; switch to Postgres by setting `DATABASE_URL` accordingly.
- When `LLM_PROVIDER=huggingface`, first run can take longer because model weights are downloaded locally.
