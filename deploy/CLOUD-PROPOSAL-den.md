# Cloud Deploy Proposal (Free-Tier First): EV News Agency (DEN)

> **Policy:** **Zero spend, no credit card, no paid resources, no account sign-up without the owner's explicit approval.**
> Preconditions checked: Twelve-Factor table all PASS, local compose (`deliverable-den`) running under 8 GB Mac cap, P0 UI + API regression green, `gitleaks` clean, base images pinned by `@sha256:` digest.

## 1. Candidate Targets & Free-Tier Limits (Verified 2026-12-05)

| Layer | Candidate Target | Free-Tier Allowance (Unpaid Demo) | Pricing / Limits Reference |
|---|---|---|---|
| App container (API + Dashboard UI) | **Google Cloud Run** (or **Fly.io** / **Render Free Web Service**) | Cloud Run free tier: 2M requests/month, 180k vCPU-sec, 360k GiB-sec/month; scale-to-zero (`min=0, max=1`) | https://cloud.google.com/run/pricing (checked 2026-12-05) |
| Authoritative Database (Replica Set) | **MongoDB Atlas M0 Shared** | 512 MB storage, shared RAM/vCPU, replica set + TLS included (`MONGODB_REQUIRE_REPLICA_SET=true`) | https://www.mongodb.com/pricing (checked 2026-12-05) |
| Event Broker | **Upstash Kafka / Redpanda Serverless Free** (or MongoDB Outbox-only mode `EVENT_BROKER_PROVIDER=mongodb` fallback) | Upstash free tier / Redpanda Serverless trial; local Redpanda remains default until the owner links cloud broker | https://upstash.com/pricing (checked 2026-12-05) |
| LLM Inference | **Local Ollama / Deterministic Mock** | Paid LLM providers stay disabled (`PUBLISHER_MODE=dry-run`); local `mock-local-llm` / free quota-capped gateway | Local Mac (`127.0.0.1:11434`) or zero-spend mock |
| X Publishing | **Dry-Run Adapter (`PUBLISHER_MODE=dry-run`)** | Zero live posts without the owner connecting OAuth2 credentials + setting `PUBLISHER_LIVE_ENABLED=true` | `dry-run-adapters` pattern |

## 2. Local vs Cloud Architecture (Twelve-Factor Parity)

```plantuml
@startuml cloud_proposal_den
skinparam componentStyle rectangle

package "Local Mac (deliverable-den)" {
  [app :8000] --> [mongodb rs0]
  [app :8000] --> [redpanda]
  [app :8000] --> [llm-mock / Ollama]
}

package "Cloud Free-Tier Demo (Unpaid Proposal)" {
  [Cloud Run (app, scale 0..1)] --> [MongoDB Atlas M0 (TLS)]
  [Cloud Run (app, scale 0..1)] --> [Redpanda Serverless / Outbox]
  [GitHub Actions CI (OIDC)] --> [Cloud Run]
}
@enduml
```

## 3. Environment Variable Contract (Names Only — Never Secrets)

| Env Var | Cloud Source |
|---|---|
| `PORT` / `HOST_PORT` / `PUBLIC_BASE_URL` | Cloud Run runtime (`PUBLIC_BASE_URL=https://<service-url>`) |
| `MONGODB_URI` / `MONGODB_REQUIRE_REPLICA_SET` / `MONGODB_REQUIRE_HA` | Provider Secret Store (Atlas M0 SRV URI, `true`) |
| `INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS_CSV` / `CORS_ALLOWED_ORIGINS_CSV` | Set to exact HTTPS `PUBLIC_BASE_URL` |
| `INTERNAL_AUTH_PASSWORD_HASH` / `INTERNAL_AUTH_JWT_SECRET` / `RUNTIME_SECRETS_MASTER_KEY` | Provider Secret Store (production refuses plaintext password) |
| `AUTH_MODE` | `oidc` (or `legacy` with HTTPS origins; `local-issuer` is blocked in production non-loopback) |
| `PUBLISHER_MODE` / `PUBLISHER_LIVE_ENABLED` | `dry-run` / `false` (until the owner approves live X account) |
| `PIPELINE_OPERATION_MAX_SOURCES` | `20` (or configured limit) |

## 4. Cost & Guardrails

- **Expected cost:** **$0.00**.
- **Hard stops against accidental billing:** Cloud Run `--max-instances=1 --min-instances=0`, MongoDB Atlas M0 free tier only (no auto-tier upgrade), `PUBLISHER_MODE=dry-run`, billing budget alert at `$1` / `50%`.

## 5. Rollout, Verification & Rollback

1. Build & scan immutable OCI image via CI (`release-images.yml`) pinned by digest.
2. Deploy with `PUBLIC_BASE_URL=https://<cloud-run-url>` and `MONGODB_URI` in secret manager.
3. Run the **same** Playwright UI + API regression suite by swapping `BASE_URL` only:
   ```bash
   BASE_URL=https://<cloud-run-url> AUTH_USER_FILE=/path/to/operator.credentials node nodejs/tests/e2e/playwrightRegression.mjs
   ```
4. **Rollback:** `gcloud run services update-traffic ... --to-revisions=<previous>=100` (instant traffic shift, MongoDB M0 intact).

## 6. What Needs the Owner's Decision / Action

1. Confirm cloud host choice (Cloud Run vs Fly.io vs Render) and provision free-tier Atlas M0 cluster + project.
2. Supply production secrets (`INTERNAL_AUTH_PASSWORD_HASH`, 32-byte `INTERNAL_AUTH_JWT_SECRET`, `RUNTIME_SECRETS_MASTER_KEY`) in provider Secret Manager.
3. Optional: connect `@ev_news_editorial` X OAuth2 account and authorize `PUBLISHER_MODE=live` + `PUBLISHER_LIVE_ENABLED=true`.
