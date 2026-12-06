# Local deliverable: EV News Agency MVP v0.1 (dry-run, no paid services)

> **Milestone 1 (PR #21) Scope & Prerequisite:** PR #21 delivers the local Docker Compose stack, `make-env.sh`, `llm-mock`, and `smoke_den_mvp.py` harness. The full runtime endpoints (`/.well-known/openid-configuration`, `INTERNAL_AUTH_TEST_USERNAME`, `PUBLISHER_MODE=dry-run`, `createPasskeyEnrollmentCode.js`) and npm BDD/E2E/Playwright suites referenced below land in **Milestone 2 (PR #25, `feature/den-87-mvp-src-and-journey`)**; land PR #25 before running end-to-end verification on `master`.

Smallest stack that runs the v0.1 journey end to end on a laptop: collect, normalize, enrich and dedup EV news from real RSS/scrape sources, pick top stories into a cited daily newsletter, and prepare dry-run X post previews behind HITL approval. Nothing is posted externally (`PUBLISHER_MODE=dry-run`, `PUBLISHER_LIVE_ENABLED=false`).

Containers (digest-pinned, `cpus` + `mem_limit` bounded): `app` (API, dashboard, built-in local RS256 OIDC issuer), `mongodb` (single-node replica set), `redpanda` (Kafka-compatible events), `llm-mock` (citation-preserving deterministic local LLM stand-in). About 0.4–0.6 GiB RAM total.

## Run

```bash
cd deploy/local-deliverable
./make-env.sh                                   # random local secrets -> app.env, operator.credentials (git-ignored)
docker compose -p deliverable-den -f compose.yml up -d --build --wait
docker compose -p deliverable-den exec app node dist/scripts/syncNewsSourcesToMongo.js   # seed the source catalog (first run)
docker compose -p deliverable-den exec app node dist/scripts/runPipelineOnce.js          # build today's newsletter (~4-5 min)
open http://localhost:8000/dashboard/           # sign in via passkey (Administration) or operator.credentials (API)
```

Stop: `docker compose -p deliverable-den -f compose.yml down`

## Owner passkey enrollment (private network only, DEN-89)

Dashboard access is passkey-first. On a fresh local stack, the first passkey can be created from **Administration -> Create first passkey** on `http://localhost:${HOST_PORT:-8000}/dashboard/`.

If a passkey is already enrolled or you are signing in from a fresh browser on a private/loopback network, generate a single-use 15-minute enrollment code via the Twelve-Factor admin container command:

```bash
docker compose -p deliverable-den exec -T app node dist/scripts/createPasskeyEnrollmentCode.js
```

Open **Administration -> Owner enrollment (private network one-time code)** in the dashboard, paste the `DEN-XXXX-XXXX-XXXX` code, click **Unlock enrollment**, and enroll your Touch ID / passkey (or remove virtual test passkeys).

## Automated tests (isolated test identity, DEN-88)

Automated scripts (`smoke_den_mvp.py`, `apiRegressionLive.mjs`, `playwrightRegression.mjs`) can target the deliverable stack (`http://localhost:8000`) or an isolated `-p den-dev` stack (`http://localhost:18000`) and authenticate using the dedicated `DEN_TEST_OPERATOR_USER` / `INTERNAL_AUTH_TEST_USERNAME` identity (or `AUTH_USER_FILE`) so owner passkey sessions are never revoked.

## Verification & Smoke Suites

```bash
# Python MVP smoke script (mirrors DEN 01 + 02 P0 scenarios; S2.4 X dry-run preview = 200 OK)
BASE_URL=http://localhost:8000 COMPOSE_PROJECT=deliverable-den python3 smoke_den_mvp.py http://localhost:8000

# Real @cucumber/cucumber BDD & UI passkey journey suites (0 pending steps), live API regression, and 6-tab Playwright UI + Axe + responsive suite
cd ../../nodejs
BASE_URL=http://localhost:18000 AUTH_USER_FILE=../deploy/local-deliverable/operator.credentials npm run test:journey:ui
BASE_URL=http://localhost:18000 AUTH_USER_FILE=../deploy/local-deliverable/operator.credentials npm run test:bdd:smoke
BASE_URL=http://localhost:18000 AUTH_USER_FILE=../deploy/local-deliverable/operator.credentials npm run test:bdd
BASE_URL=http://localhost:18000 AUTH_USER_FILE=../deploy/local-deliverable/operator.credentials npm run test:e2e:api
BASE_URL=http://localhost:18000 AUTH_USER_FILE=../deploy/local-deliverable/operator.credentials npm run test:e2e:playwright
```

- `PUBLISHER_MODE=dry-run` / `PUBLISHER_LIVE_ENABLED=false`: `prepare-x-post` and `approve-and-post-to-x` generate X previews and `{ mode: "dry-run", posted: false }` receipts without connected X OAuth credentials and display a visible `DRY RUN` badge in the dashboard HITL sidebar.
- `llm-mock` preserves `[A1]..[An]` citations for Turkish newsletter refinement and returns schema-valid X post JSON; `approve-convert-tr` and `/refine` succeed against the mock LLM or an optional local Ollama instance.
- Stages 3–7 (video, Shorts, engagement, comment replies) live in the `den-*` services and are outside this single-stack deliverable.
