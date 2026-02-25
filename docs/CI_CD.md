# CI/CD

Node.js is the only supported runtime in CI/CD.

## CI workflow
File: `.github/workflows/ci.yml`

Triggers:
- Push to `master`/`main`
- Pull requests
- Manual (`workflow_dispatch`)

Stages:
1. **Quality (Node 20)**
   - Install Node dependencies (`npm ci`) with npm cache
   - `node ../scripts/verify_principles.mjs`
   - `npm run prisma:generate`
   - `npm run prisma:push`
   - `npm test`
   - `npm run test:node-only` (Node-only guard suite with minimum 93% coverage)
   - `npm run build`
   - UAT workflow smoke:
     - starts local LLM mock (`node scripts/mock-local-llm.mjs`)
     - starts app (`npm run start`)
     - disables existing sources for deterministic pipeline timing
     - runs `npm run test:uat`
2. **Docker Build**
   - Build Node image from `./nodejs/Dockerfile`
3. **Compose Smoke**
   - Start root compose stack
   - Verify `GET /health`
   - Verify dashboard route `/dashboard/`
   - Tear down stack

## Release workflow
File: `.github/workflows/release-images.yml`

Triggers:
- Tag push `v*`
- Manual (`workflow_dispatch`)

Behavior:
- Logs in to GHCR
- Builds and pushes multi-arch Node image (`linux/amd64`, `linux/arm64`)
- Pushes tags:
  - release tag ref
  - commit SHA
  - `latest`

Image:
- `ghcr.io/<owner>/daily-ev-news-agent-node`

## Local equivalents
- `make verify-principles`
- `make test`
- `make build`
- `make ci-local`
- `make compose-smoke`
- `cd nodejs && npm run test:node-only`
- `cd nodejs && npm run test:uat`
