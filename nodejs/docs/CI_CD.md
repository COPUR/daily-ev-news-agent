# CI/CD Guide (Node Runtime)

This document describes CI/CD for the Node runtime.

## 1) Workflows

### 1.1 CI

File:
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/.github/workflows/ci.yml`

Triggers:
- push to `main`/`master`
- pull requests
- manual dispatch

Jobs:
1. `quality`
   - `node ../scripts/verify_principles.mjs`
   - `npm run prisma:generate`
   - `npm run prisma:push`
   - `npm test`
   - `npm run test:node-only` (Node-only guard, >=93% coverage)
   - `npm run build`
   - UAT workflow smoke (`npm run test:uat`) against local app + local LLM mock
   - sources are disabled before UAT in CI to keep pipeline timing deterministic
2. `docker-build`
   - builds Node image from `nodejs/Dockerfile`
3. `compose-smoke`
   - starts root compose stack and checks `/health` and `/dashboard/`

### 1.2 Release Images

File:
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/.github/workflows/release-images.yml`

Behavior:
- builds and pushes `ghcr.io/<owner>/daily-ev-news-agent-node`
- publishes `linux/amd64` and `linux/arm64`
- tags with release ref, SHA, and `latest`

## 2) Local CI Parity

From `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs`:

```bash
npm ci
npm run prisma:generate
npm run prisma:push
npm test
npm run build
npm run test:uat
```

From repo root:

```bash
make verify-principles
make ci-local
make compose-smoke
```
