# Local deliverable: EV News Agency MVP v0.1 (dry-run, no paid services)

Smallest stack that runs the v0.1 journey end to end on a laptop: collect, normalize, enrich and dedup EV news from real RSS sources, then pick top stories into a cited daily newsletter. Publishing stays HITL-gated, and nothing is posted.

Containers: `app` (API + dashboard), `mongodb` (single-node replica set), `redpanda` (events), `llm-mock` (no paid LLM). About 0.6 GiB RAM total, with memory limits set per container.

## Run

```bash
cd deploy/local-deliverable
./make-env.sh                                   # random local secrets -> app.env, operator.credentials (git-ignored)
docker compose -p deliverable-den -f compose.yml up -d --build
docker compose -p deliverable-den exec app node dist/scripts/syncNewsSourcesToMongo.js   # seed the source catalog (first run)
docker compose -p deliverable-den exec app node dist/scripts/runPipelineOnce.js          # build today's newsletter (~5 min)
open http://localhost:8000/dashboard/           # log in with operator.credentials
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

Automated scripts (`smoke_den_mvp.py`, `apiRegressionLive.mjs`, `playwrightRegression.mjs`) default to `http://localhost:18000` (`-p den-dev`) and authenticate using the dedicated `DEN_TEST_OPERATOR_USER` / `INTERNAL_AUTH_TEST_USERNAME` identity (never the owner account) so owner passkey sessions are never revoked.

## Smoke test (mirrors gherkin DEN 01 + 02 P0 scenarios)

```bash
HOST_PORT=18000 BASE_URL=http://localhost:18000 python3 smoke_den_mvp.py http://localhost:18000
```

Result on 5 Dec 2026: 18/19 PASS. The failing step is S2.4: `prepare-x-post` returns `503 x_oauth_not_connected`, because there is no X dry-run adapter yet (DEN-62).

## Known gaps
- No X dry-run preview without a connected X OAuth2 account (DEN-62).
- The `approve-convert-tr` step needs a real local model (Ollama/Gemma). The mock's Turkish output fails citation readiness.
- Stages 3-7 (video, Shorts, engagement, replies) live in the den-* services and are not part of this stack.
