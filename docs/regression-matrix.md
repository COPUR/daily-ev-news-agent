# DEN EV News Agent — Full Regression Traceability Matrix (`DEN-87`)

This matrix maps every user-facing feature, Addendum 2 backend/API flow, live UI tab journey, run `d4e73249` defect fix, and Twelve-Factor / security control to executable automated verification suites.

## 1. Automated Verification Suites

| Suite ID | Command | Scope & Layer |
|---|---|---|
| `UNIT-TDD` | `npm test` | Vitest unit + contract suite (includes `sourcesAuthBola.test.ts`, `localAuthAndTwelveFactor.test.ts`, `xDryRunPublisher.test.ts`, `turkishOllamaCitations.test.ts`, `runTraceAndScraperFixes.test.ts`, `regressionApiFlows.test.ts`) |
| `API-LIVE` | `npm run test:e2e:api` (`tests/e2e/apiRegressionLive.mjs`) | Live HTTP regression against running stack (`BASE_URL`), exercising auth, negative authz checks, sources CRUD/toggle, pipeline prepare/cooldown/trace, newsletter/citations, HITL X dry-run, and token revocation |
| `UI-PW` | `npm run test:e2e:playwright` (`tests/e2e/playwrightRegression.mjs`) | Headless Chrome browser journey across all 6 top-level tabs (`Install`, `Review`, `Operations`, `Debugger`, `Administration`, `Advanced`), CDP WebAuthn virtual passkey sign-in, Run Pipeline confirmation phrase, Run Trace modal, draft edit + Save, HITL `DRY RUN` badge, `@axe-core/playwright` WCAG audit, and desktop (`1280x800`) + mobile (`360x780`) layout overflow checks |
| `BDD-SMOKE` | `npm run test:bdd:smoke` | `@cucumber/cucumber` real step definitions against `tests/features/den/01_collect_news.feature` & `02_newsletter_and_x_thread.feature` (`pending=0`) |

## 2. Feature & Defect Coverage Matrix

| Flow / Control Area | Verified Behavior | Unit/Contract Test | Live API / UI / BDD |
|---|---|---|---|
| **Sources AuthZ & BOLA** | Unauthenticated `POST /sources`, `PUT /sources/:id`, `POST /sources/:id/toggle`, `DELETE /sources/:id`, `POST /sources/test-scrape`, `POST /x/api-request` return `401` with `WWW-Authenticate: Bearer` + passkey guidance | [sourcesAuthBola.test.ts](../nodejs/tests/sourcesAuthBola.test.ts) | `API-LIVE` #3, #5 |
| **Sources CRUD & Toggle** | Authenticated create, update, enable/disable toggle, pagination list, and cleanup delete | [sourcesAuthBola.test.ts](../nodejs/tests/sourcesAuthBola.test.ts) | `API-LIVE` #5; `UI-PW` Step 6 |
| **Pipeline Prepare, Cap & Cooldown** | `PIPELINE_OPERATION_MAX_SOURCES` >= 20 allows all active sources (`>15`), rejects exceeding cap (`400`), rejects missing/bad confirmation (`409`), enforces cooldown (`409`) | [regressionApiFlows.test.ts](../nodejs/tests/regressionApiFlows.test.ts) | `API-LIVE` #6; `UI-PW` Step 4 |
| **Pipeline Stages & Run Trace** | 6 stages (`ingestion`, `normalization`, `enrichment`, `dedup`, `post_generation`, `turkish_news`), wall-clock ingestion `durationMs` separated from `summedSourceDurationMs` (`d4e73249` b) | [runTraceAndScraperFixes.test.ts](../nodejs/tests/runTraceAndScraperFixes.test.ts), [regressionApiFlows.test.ts](../nodejs/tests/regressionApiFlows.test.ts) | `API-LIVE` #6; `UI-PW` Step 6 (`#runTraceModal`) |
| **Scraper Nav Filtering & 403 Backoff** | Automobilwoche nav links denied & bare `a[href]` removed (`d4e73249` a); HTTP 403 `source_blocked` records `outcome: "blocked"` and backs off without polluting `errorsCount` (`d4e73249` c) | [runTraceAndScraperFixes.test.ts](../nodejs/tests/runTraceAndScraperFixes.test.ts) | `BDD-SMOKE` (`01_collect_news.feature`) |
| **0-Selected Stage Summary** | Zero selected articles logs `"Rank & Draft skipped: no new stories since the last run"` (`d4e73249` d) | [runTraceAndScraperFixes.test.ts](../nodejs/tests/runTraceAndScraperFixes.test.ts), [regressionApiFlows.test.ts](../nodejs/tests/regressionApiFlows.test.ts) | `UI-PW` Step 4 & Step 6 |
| **Newsletter Citations & TR Variant** | Missing/orphan `[A1]..[An]` citation validation and local mock LLM JSON citation preservation | [turkishOllamaCitations.test.ts](../nodejs/tests/turkishOllamaCitations.test.ts), [regressionApiFlows.test.ts](../nodejs/tests/regressionApiFlows.test.ts) | `API-LIVE` #7; `UI-PW` Step 7; `BDD-SMOKE` |
| **HITL Refusal & X Dry-Run** | Direct `post-to-x` without approval refuses `409`; `PUBLISHER_MODE=dry-run` prepares X preview without OAuth and records `{ mode: "dry-run", posted: false }` with zero live HTTP calls; UI shows `DRY RUN` | [xDryRunPublisher.test.ts](../nodejs/tests/xDryRunPublisher.test.ts), [regressionApiFlows.test.ts](../nodejs/tests/regressionApiFlows.test.ts) | `API-LIVE` #7; `UI-PW` Step 7; `BDD-SMOKE` (`S2.4`) |
| **Unified Auth & Local OIDC** | `Authorization: Bearer <JWT>` used identically by UI & API, RS256 `/.well-known/openid-configuration` & `/jwks.json`, production non-loopback `local-issuer` rejected, `/api/logout` revokes active token | [localAuthAndTwelveFactor.test.ts](../nodejs/tests/localAuthAndTwelveFactor.test.ts), [regressionApiFlows.test.ts](../nodejs/tests/regressionApiFlows.test.ts) | `API-LIVE` #2, #4, #8; `UI-PW` Step 2 |
| **6-Tab UI, A11y & Responsive** | Same-origin `/` -> `/dashboard/`, CDP virtual passkey login, all 6 top-level tabs + Advanced subtabs, draft edit & save, 0 critical/serious Axe violations, desktop/mobile overflow <= 2px | [dashboardPasskeyAuthUi.test.ts](../nodejs/tests/dashboardPasskeyAuthUi.test.ts), [dashboardXOAuthUi.test.ts](../nodejs/tests/dashboardXOAuthUi.test.ts) | `UI-PW` Steps 1–8 |
