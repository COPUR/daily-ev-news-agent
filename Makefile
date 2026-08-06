NODE_DIR ?= nodejs
NPM ?= npm

.PHONY: install mongo-indexes mongo-reconcile mongo-query-plans mongo-distribution-policy mongo-distribution-readiness verify-storage verify-docs seed build test verify-branch-naming verify-repo-hygiene verify-principles verify-migration verify-migration-local verify-dependencies verify-architecture verify-boundary-checklist verify-ddd-hex run run-pipeline ci-local compose-smoke docker-dev docker-prod cluster-up cluster-down uat

install:
	cd $(NODE_DIR) && $(NPM) install --no-audit --no-fund

mongo-indexes:
	cd $(NODE_DIR) && $(NPM) run mongo:indexes

mongo-reconcile:
	cd $(NODE_DIR) && $(NPM) run mongo:reconcile

mongo-query-plans:
	cd $(NODE_DIR) && $(NPM) run mongo:query-plans

mongo-distribution-policy:
	cd $(NODE_DIR) && $(NPM) run mongo:distribution-policy

mongo-distribution-readiness:
	cd $(NODE_DIR) && $(NPM) run mongo:distribution-readiness

verify-storage:
	cd $(NODE_DIR) && $(NPM) run storage:guardrails

verify-docs:
	cd $(NODE_DIR) && $(NPM) run docs:guardrails

seed: mongo-indexes
	cd $(NODE_DIR) && $(NPM) run seed

build:
	cd $(NODE_DIR) && $(NPM) run build

test:
	cd $(NODE_DIR) && $(NPM) test && $(NPM) run test:node-only

verify-branch-naming:
	node scripts/check_branch_naming.mjs

verify-repo-hygiene:
	node scripts/check_repo_hygiene.mjs

verify-principles:
	node scripts/verify_principles.mjs

verify-migration:
	node scripts/check_migration_guardrails.mjs

verify-migration-local:
	node scripts/check_migration_guardrails.mjs --allow-local-env

verify-dependencies:
	node scripts/check_dependency_guardrails.mjs

verify-architecture:
	node scripts/check_architecture_boundaries.mjs

verify-boundary-checklist:
	node scripts/check_boundary_checklist.mjs

verify-ddd-hex:
	node scripts/check_ddd_hex_guardrails.mjs

run:
	cd $(NODE_DIR) && $(NPM) run dev

run-pipeline:
	cd $(NODE_DIR) && $(NPM) run run:pipeline

ci-local: verify-branch-naming verify-repo-hygiene verify-principles verify-storage verify-docs build test

compose-smoke:
	cp nodejs/.env.example nodejs/.env
	docker compose up -d --build
	@echo "Waiting for app health..."
	@for i in $$(seq 1 45); do \
		if curl -fsS http://127.0.0.1:8000/health >/dev/null 2>&1; then \
			echo "App is healthy"; \
			break; \
		fi; \
		sleep 2; \
	done
	curl -fsS http://127.0.0.1:8000/dashboard/ >/dev/null
	docker compose down -v

docker-dev:
	docker compose up --build

docker-prod:
	docker compose -f docker-compose.prod.yml up --build -d

cluster-up:
	./scripts/cluster-up.sh

cluster-down:
	./scripts/cluster-down.sh

uat:
	cd $(NODE_DIR) && $(NPM) run test:uat
