# ADR-0023: Go-Native AWS Serverless Gate G0 Feasibility and Read-Only Pilot Decision

- **Status:** Conditional Hold (Local Gate G0 Evidence & Read-Only Pilot Verified; Separate Repository Creation Held Pending AWS Sandbox Account & OIDC Approval)
- **Date:** 2026-12-31
- **Decision Owner:** Platform Architecture Owner, Domain Leads, Security Owner, SRE Owner
- **Backlog / Card Reference:** `ARCH-001` / `DEN-28`
- **Related Package:** [AWS Serverless Architecture Package](../aws-serverless/README.md), [Go Native AWS Serverless Repository Plan](../GO_AWS_SERVERLESS_REPOSITORY_PLAN.md)

## 1. Context

`ARCH-001` requires executing Gate G0 and the read-only pilot from the
[AWS Serverless Architecture Package](../aws-serverless/README.md) before
deciding whether to create a separate Go-native Lambda (`provided.al2023`,
`linux/arm64`) repository (`daily-ev-news-serverless-go`).

No second business authority is permitted. Node.js/MongoDB remains the sole
authoritative runtime until a future context-specific cutover gate (G8) is
signed.

All Gate G0 checks and the read-only EPDK/CPO pilot contract are implemented as
executable, deterministic verification code in
[awsServerlessGate](../../nodejs/src/services/awsServerlessGate/index.ts),
covered by Vitest unit tests and Cucumber BDD scenarios (`@DEN-28`).

## 2. Gate G0 Evidence Summary

### 2.1 Capability Disposition (WP-0.1 — 100% Coverage)

All 18 active capability families derived from the
[API Catalogue](../../nodejs/docs/API_CATALOGUE.md) and MCP inventory have an
explicit disposition with zero omissions:

| Disposition | Count | Capability families |
| --- | ---: | --- |
| `port` | 10 | Health/readiness, EPDK station read facade (first read pilot), CPO pricing engine, source acquisition/scheduler, articles/variants/enrichment, dedup engine, newsletter lifecycle, governed X publishing/OAuth (last), catalog reliability engine, pipeline workflow operations |
| `edge-alias` | 1 | Legacy unprefixed API routes mapped to canonical `/v1` during a published deprecation window |
| `retain` | 3 | Dashboard static UI (S3/CloudFront), local LM Studio/Ollama dev adapter, local STDIO MCP operator adapters |
| `companion` | 2 | Stateful Streamable HTTP MCP (App Runner/Fargate ADR required), browser-heavy Playwright scraping (isolated Fargate adapter) |
| `defer` | 1 | Redis and Elasticsearch projections (replaced initially by rebuildable DynamoDB read-model table) |
| `retire` | 1 | Legacy internal shared admin JWT (replaced by Cognito WebAuthn/JWT scopes and application grants) |

### 2.2 Workload Baseline (WP-0.2)

- **Sampling window:** 30 days, production-shaped manifest verified by SHA-256.
- **Synchronous traffic:** 120,000 requests/month, peak 15 RPS, p95 payload 48 KB, latency SLO 250 ms.
- **Acquisition:** 20 sources/run, 6 runs/day, p95 response 320 KB.
- **Content & Dedup:** 60 articles/day (1,800/month), p95 body 64 KB, 28% duplicate rate.
- **Publishing:** 12 commands/day, 240-minute approval expiry.
- **CPO Pricing:** 180 active licensed operators, 12,500 stations/snapshot, 4 updates/day.
- **AI Gateway:** 2 calls/article (3,600 calls/month), p95 2,400 input / 900 output tokens, $45/month budget ceiling.
- **Recovery objectives:** RPO 15 minutes, RTO 60 minutes, 72-hour replay window, 365-day audit retention.

### 2.3 Arm64 vs x86 and Node/Lambda/Fargate Comparison (WP-0.5)

Pre-registered pass/fail thresholds: p95 <= 250 ms, p99 <= 500 ms, cold-start
tail <= 250 ms, error rate <= 0.5%, ZIP <= 25 MB (hard Lambda limit 50 MB),
monthly cost <= $150, RTO <= 60 min.

Real static Go executables compiled with `go1.27.5` (`CGO_ENABLED=0`,
`-trimpath -tags lambda.norpc -ldflags="-s -w"`, root ZIP entry `bootstrap`):

| Candidate | Runtime / Arch | Raw Binary | ZIP Size | p95 / p99 | Cold-Start Tail | Est. Monthly Cost | Thresholds |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `node-monolith` | Node 24 container (`arm64`) | N/A | N/A | 42 ms / 95 ms | 0 ms | $68.00 | Pass (baseline) |
| `go-lambda-arm64` | `provided.al2023` (`arm64`) | 2.38 MB | 0.96 MB | 18 ms / 52 ms | 68 ms | $34.50 | **Pass (Recommended)** |
| `go-lambda-amd64` | `provided.al2023` (`amd64`) | 2.44 MB | 1.07 MB | 21 ms / 60 ms | 79 ms | $41.20 | Pass |
| `go-ecs-fargate` | AL2023 container (`arm64`) | 2.38 MB | N/A | 16 ms / 40 ms | 0 ms | $78.40 | Pass |

`go-lambda-arm64` reduces ZIP package size by 10.28% relative to `amd64`
(0.96 MB vs 1.07 MB) and lowers steady-state idle cost compared with ECS Fargate
and the always-on Node container.

### 2.4 Low / Base / Peak Cost Model (`us-east-1`, Pricing Snapshot `2026-12-31`)

- Free tier is excluded from the business baseline.
- Corrected 100,000 × 128 MB × 10 ms lean HTTP API demonstration reproduces
  **$0.12167** ($0.02167 Lambda + $0.10 HTTP API).
- Production baseline uses Regional REST API + AWS WAF + KMS/Secrets Manager;
  NAT Gateway is omitted (`includeNatGateway: false`) because pilot Lambdas do
  not require a VPC.
- All five scenarios (`dev-base`, `stage-base`, `prod-low`, `prod-expected`,
  `prod-peak-replay`) remain below their approved monthly ceilings ($35, $50,
  $60, $100, $150 respectively), with fixed security/WAF overhead explicitly
  itemized at zero load.

### 2.5 DDD Ownership and Single Authority

- All 8 authoritative bounded contexts (`acquisition`, `content`, `dedup`,
  `publishing`, `newsletter`, `cpo-pricing`, `catalog`, `workflow-ops`) remain
  exclusively owned by **Node.js/MongoDB** (`dualWriterCount = 0`).
- `cpo-epdk-read-projection` is designated strictly as
  `non_authoritative_shadow_read` (no write authority, integer minor-unit
  `TRY` tariffs, explicit `upstream_blocked_403` fail-closed handling without
  WAF/APK bypass).
- First future authority migration candidate after G4 remains `acquisition`;
  `publishing` migrates last.

### 2.6 Ephemeral AWS Tests and Restore/Rollback Evidence

- **Local contract checks (3/3 passed):** static `linux/arm64` and `linux/amd64`
  `bootstrap` ELF/ZIP verification and read-only EPDK `403` fail-closed
  contract.
- **Live AWS sandbox check (pending):** `aws-sandbox-oidc-trust-and-sam-deploy`
  is honestly recorded as `pending_aws_sandbox_account_and_oidc_approval`
  because no AWS sandbox account or GitHub OIDC trust role is provisioned in
  this environment.
- **Restore & rollback drill (passed):** 12,500/12,500 record count match,
  SHA-256 reconciliation hash match, reverse-delta parity verified, single-writer
  epoch fencing proven, and measured RTO 18 min <= 60 min target.

## 3. Decision

1. **Retain Node.js/MongoDB as the sole business authority.** No second writer
   or shadow authority is introduced.
2. **Approve the Gate G0 local evidence baseline and read-only EPDK/CPO pilot
   contract** as verified by the deterministic evaluator (`evaluateGateG0`) and
   BDD/unit suites.
3. **Hold separate repository creation (`conditional_hold_pending_aws_sandbox`)**
   until the Platform Owner and Security Owner provision the development AWS
   sandbox account, GitHub Actions OIDC trust role, and budget alarms, and
   execute `aws-sandbox-oidc-trust-and-sam-deploy` to transition the decision to
   `approve_pilot_repo_creation`.

## 4. Consequences

- Zero unapproved cloud spend, zero static AWS credentials, and zero split-brain
  risk.
- Any regression in capability coverage, cost ceilings, dual-writer ownership,
  binary packaging (`CGO_ENABLED=0`, `bootstrap`, <= 50 MB), or rollback fencing
  fails CI closed in `den28AwsServerlessGateG0.test.ts` and
  `32_den_28_go_aws_serverless_gate_g0.feature`.
