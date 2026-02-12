# CI/CD

> Python CI is still present. Node CI workflow is available at `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/.github/workflows/ci-node.yml` and tracked for hardening in `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/BACKLOG.md` (`N-009`).

## CI workflow
File: `.github/workflows/ci.yml`

Triggers:
- Push to `master`/`main`
- Pull requests
- Manual (`workflow_dispatch`)

Stages:
1. **Quality (Python 3.11 + 3.12)**
   - Install dependencies
   - `pip check`
   - `python scripts/verify_principles.py`
   - `python -m compileall app tests`
   - `pytest -q`
2. **Docker Build**
   - Build API and dashboard images
3. **Compose Smoke**
   - Start full stack with `docker compose`
   - Verify API health and dashboard endpoint
   - Tear down stack

## Release workflow
File: `.github/workflows/release-images.yml`

Triggers:
- Tag push `v*`
- Manual (`workflow_dispatch`)

Behavior:
- Logs in to GHCR
- Builds and pushes multi-arch images (`linux/amd64`, `linux/arm64`)
- Pushes tags:
  - release tag ref
  - commit SHA
  - `latest`

Images:
- `ghcr.io/<owner>/daily-ev-news-agent-api`
- `ghcr.io/<owner>/daily-ev-news-agent-dashboard`

## Local equivalents
- `make ci-local`
- `make compose-smoke`
- `make node-install`
- `make node-build`
- `make node-test`
