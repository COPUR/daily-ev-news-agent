PYTHON ?= python3

.PHONY: install test seed run-api run-dashboard run-pipeline docker-dev docker-prod

install:
	$(PYTHON) -m venv .venv
	. .venv/bin/activate && pip install -U pip && pip install -r requirements.txt

test:
	. .venv/bin/activate && pytest -q

seed:
	. .venv/bin/activate && python scripts/seed_sources.py

run-api:
	. .venv/bin/activate && uvicorn app.api.main:app --host 0.0.0.0 --port 8000

run-dashboard:
	. .venv/bin/activate && streamlit run app/dashboard/streamlit_app.py

run-pipeline:
	. .venv/bin/activate && python scripts/run_pipeline_once.py

docker-dev:
	docker compose up --build

docker-prod:
	docker compose -f docker-compose.prod.yml up --build -d
