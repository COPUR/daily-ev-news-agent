# CI/CD Guide (Node Runtime)

This document describes CI/CD for the Node implementation.

## 1) Current Workflows

### 1.1 Node CI

File:

- `.github/workflows/ci-node.yml`

Triggers:

- push to `main` or `master`
- pull requests
- manual dispatch

Jobs:

1. `node-quality`
   - `npm install`
   - `npm run prisma:generate`
   - `npm run prisma:push`
   - `npm test`
   - `npm run build`
2. `node-docker`
   - builds Node image from `nodejs/Dockerfile`

### 1.2 Legacy Python CI and Release

Still present in repository:

- `.github/workflows/ci.yml`
- `.github/workflows/release-images.yml`

These are legacy migration artifacts and should be treated as non-primary for Node runtime governance.

## 2) CI Sequence Diagram

```mermaid
sequenceDiagram
    participant Dev as Developer
    participant GH as GitHub
    participant CI as CI Node Workflow
    participant Docker as Docker Build Job

    Dev->>GH: push / open PR
    GH->>CI: trigger ci-node.yml
    CI->>CI: npm install
    CI->>CI: prisma generate + prisma push
    CI->>CI: vitest
    CI->>CI: tsc build
    CI->>Docker: build node image
    Docker-->>GH: pass/fail status checks
```

## 3) Required Quality Gates

Recommended branch protection for Node delivery:

- `node-quality` must pass
- `node-docker` must pass
- at least one code review approval
- no unresolved conversations

## 4) Local CI Parity

From `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs`:

```bash
npm install
npm run prisma:generate
npm run prisma:push
npm test
npm run build
docker build -t daily-ev-news-agent-node:local .
```

## 5) Deployment Promotion Model

Current state:

- CI validates build/test
- deployment is manual (local host / compose)

Recommended promotion flow:

1. Merge to main after CI green.
2. Build versioned Node image.
3. Deploy to target host with immutable image tag.
4. Run post-deploy health checks:
   - `/health`
   - `/health/verbose`
   - dashboard smoke at `/dashboard/`

## 6) Proposed Node Release Workflow (Gap)

Current `release-images.yml` publishes legacy Python images, not Node image.

To complete Node CD:

- add `release-node-image.yml` with:
  - tag trigger `v*`
  - build/push `nodejs/Dockerfile` to GHCR
  - multi-arch images (`amd64`, `arm64`)
  - SBOM/provenance optional hardening

## 7) CI/CD Use Cases

| Use Case | Trigger | Expected Output |
|---|---|---|
| PR validation | pull_request | test/build status + Docker build check |
| Main branch quality gate | push main/master | repeat validation for merge safety |
| Manual check | workflow_dispatch | on-demand pipeline run |
| Release publish (target state) | git tag | versioned Node image pushed to registry |

## 8) Failure Triage

Order for debugging CI failures:

1. Dependency install issues
2. Prisma generation/schema drift
3. Test failures (logic regressions)
4. TypeScript compile failures
5. Docker build failures

Fast local reproduction:

```bash
npm test -- --run
npm run build
docker build -t daily-ev-news-agent-node:ci .
```

## 9) Governance Notes

- Keep workflow runtime pinned to Node 20 for compatibility with repo scripts.
- Keep Prisma schema and tests version-controlled with code changes.
- Update CI when new runtime-critical endpoints or environment dependencies are introduced.
