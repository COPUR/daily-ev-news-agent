PYTHON ?= python3

.PHONY: install test verify-principles compile seed run-api run-dashboard run-pipeline ci-local compose-smoke docker-dev docker-prod \
	node-install node-build node-seed node-dev node-run-pipeline node-test node-docker

install:
	$(PYTHON) -m venv .venv
	. .venv/bin/activate && pip install -U pip && pip install -r requirements.txt

test:
	. .venv/bin/activate && pytest -q

verify-principles:
	. .venv/bin/activate && python scripts/verify_principles.py

compile:
	. .venv/bin/activate && python -m compileall app tests

ci-local: verify-principles compile test

seed:
	. .venv/bin/activate && python scripts/seed_sources.py

run-api:
	. .venv/bin/activate && uvicorn app.api.main:app --host 0.0.0.0 --port 8000

run-dashboard:
	. .venv/bin/activate && streamlit run app/dashboard/streamlit_app.py

run-pipeline:
	. .venv/bin/activate && python scripts/run_pipeline_once.py

compose-smoke:
	cp .env.example .env
	docker compose up -d --build
	@echo "Waiting for API health..."
	@for i in $$(seq 1 45); do \
		if curl -fsS http://127.0.0.1:8000/health >/dev/null 2>&1; then \
			echo "API is healthy"; \
			break; \
		fi; \
		sleep 2; \
	done
	curl -fsS http://127.0.0.1:8501/ >/dev/null
	docker compose down -v

docker-dev:
	docker compose up --build

docker-prod:
	docker compose -f docker-compose.prod.yml up --build -d

node-install:
	cd nodejs && npm install

node-build:
	cd nodejs && npm run build

node-seed:
	cd nodejs && npm run prisma:generate && npm run prisma:push && npm run seed

node-dev:
	cd nodejs && npm run dev

node-run-pipeline:
	cd nodejs && npm run run:pipeline

node-test:
	cd nodejs && npm test

node-docker:
	cd nodejs && docker compose up --build
