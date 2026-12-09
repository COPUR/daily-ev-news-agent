# DEN-95 Phase 0 Companion Spec: Data Architecture, Distributed Computation & Vault Threat Model

- **Date:** 2026-12-07 (Asia/Dubai)
- **Status:** Proposed — Phase 0 Gate (`DEN-94` / `DEN-95`)
- **Parent ADR:** `docs/architecture/ADR-0022-5N1K-MEDIA-X-VAULT-PLATFORM.md`

---

## 1. Data Architecture & Ownership Catalog

### 1.1 Storage Separation & Classification Rules

| Storage Tier | Role | Stored Content | Strictly Prohibited |
| --- | --- | --- | --- |
| **MongoDB (`rs0`, unsharded)** | Domain & Operational Authority | Entity metadata, lineage IDs, state machines, SHA-256 digests, object keys, outbox/inbox claims, distributed leases, spend ledger, non-secret Vault metadata | Media binary blobs; plaintext or ciphertext OAuth tokens/secrets; owner PII |
| **Object Storage (`MediaObjectStorePort`: MinIO/S3 or CI `local-fs`)** | Immutable Content-Addressed Blobs | Reference `.wav`, synthesized segment/master `.wav`/`.aac`, slide frames `.png`, rendered `.mp4`, optional `.srt` captions | Secrets; mutable workflow state; unstripped EXIF/XMP/ID3 tags |
| **Secrets Backend (`SecretsBackendPort`: AES-256-GCM + Env/Keychain KEK or OpenBao)** | Envelope-Encrypted Ciphertext Store | OAuth2 `access_token`, `refresh_token`, `client_secret`, PKCE `code_verifier`, retiring OAuth 1.0a keys | Unencrypted keys in git/YAML; non-secret operational indexes |

- **PII / `@steerF0cus` Anonymity Tiers:**
  - `PUBLIC_SAFE`: Public source attributions and `@steerF0cus` output; must pass `anonymity.forbidden_terms` word-boundary DLP filter and `strip_metadata: true` (`ffprobe` + binary atom scan).
  - `INTERNAL_CONFIDENTIAL`: Pipeline/telemetry/spend/config metadata; uses opaque operator surrogate IDs (`op_<uuid>`), never personal owner names, cities, emails, or workstation paths.
  - `SECRET`: All four Vault entities (`credential`, `connection`, `token-version`, `audit`). Ciphertext never enters MongoDB; read DTOs never project secret material; mutating endpoints require fresh WebAuthn passkey step-up (`<= 300s`).

### 1.2 Pipeline & Media Entities (12 Entities)

| # | Entity | Collection / Store | Sole Owning Context | Lineage (Upstream -> Downstream) | Retention & Schema Versioning | Classification |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `source` | `sources` (existing) | Source Acquisition | Config -> `raw_items` (`authSecretRef` replaces inline auth secrets) | Soft-disable only (`enabled: false`); `schemaVersion: 1` optional additive fields | `INTERNAL_CONFIDENTIAL` |
| 2 | `item` | `raw_items` (existing) | Source Acquisition | `sources` + `pipeline_runs` -> `articles`; large payloads (`> 256 KB`) offloaded to Object Store `den-raw/items/{runId}/{rawItemId}.gz` | **30d** hot MongoDB -> 90d cold purge; additive optional `payloadObjectKey` | `PUBLIC_SAFE` |
| 3 | `story` | `articles` + `dedup_clusters` (existing) | Content & Editorial / Dedup | `raw_items` -> `dedup_clusters` -> `story_5n1k_drafts` | **365d** active; additive optional `mediaPipelineStatus` | `PUBLIC_SAFE` |
| 4 | `5N1K draft` | `story_5n1k_drafts` (new) | Editorial Synthesis | `articles` + `den_config_versions` -> `voice_scripts`, `publish_jobs` (`what/where/when/how/why/who`, `whyTrMatters`, `sourceCitations[] >= 2`, grounding & anonymity flags) | **365d**; immutable once `approved`, edits bump `draftRevision`; `schemaVersion: 1` | `PUBLIC_SAFE` |
| 5 | `script` | `voice_scripts` (new) | Editorial Synthesis | `story_5n1k_drafts` + `den_config_versions` -> `audio_assets`, `video_assets` (`scriptTextTr`, `segments[]`, `estimatedDurationS` in `15-45s`, `scriptSha256`) | **365d**; immutable per `scriptSha256`; `schemaVersion: 1` | `PUBLIC_SAFE` |
| 6 | `audio asset` | `audio_assets` (new) + Object Store | Media Production | `voice_scripts` + `den_config_versions` -> `video_assets`; bytes at `den-media/audio/{storyId}/{id}.wav` | **90d** superseded / **365d** published; `schemaVersion: 1` | `PUBLIC_SAFE` |
| 7 | `video asset` | `video_assets` (new) + Object Store | Media Production | `audio_assets` + frames -> `publish_jobs`; bytes at `den-media/video/{storyId}/{id}.mp4` (`1280x720`, `25fps`, `libx264/aac`, `metadataStripped: true`) | **90d** superseded / **365d** published; `schemaVersion: 1` | `PUBLIC_SAFE` |
| 8 | `publish job` | `publish_jobs` (new) + `event_outbox` | Publishing | `story_5n1k_drafts` + `video_assets` + `social_connections` + HITL approval -> `x_posts`, `posted_news` | **365d** job / **30d** dispatched outbox; `schemaVersion: 1` | `PUBLIC_SAFE` payload / `INTERNAL_CONFIDENTIAL` `approvedByOpId` |
| 9 | `X post` | `x_posts` (new) + `posted_news` | Publishing | `publish_jobs` -> `x_post_metrics` (`postRole`: `main_video` \| `source_reply`, `parentXPostId`, `xPostId`, `mediaId`, `pollId`, `isDryRun`) | **730d** publication ledger; `schemaVersion: 1` | `PUBLIC_SAFE` |
| 10 | `metrics` | `x_post_metrics` (new) | Publishing | `x_posts` (`T+1h`/`T+6h`/`T+24h`/`T+7d`) -> Published Screen (`impressions`, `likes`, `reposts`, `replies`, `pollResults[]`) | **365d** detailed -> daily rollup after 90d; `schemaVersion: 1` | `PUBLIC_SAFE` |
| 11 | `spend ledger` | `spend_ledger_entries` (new) | Publishing | `publish_jobs` / `x_post_metrics` -> Budget Breaker (append-only micro-USD entries; corrections via negative `reversal` rows) | **730d** financial/quota audit; `schemaVersion: 1` | `INTERNAL_CONFIDENTIAL` |
| 12 | `config version` | `den_config_versions` (new) | Identity & Admin | YAML defaults + UI overrides -> workers (`configSha256`, `secretVarNamesOnly[]`, immutable pointer per version) | **730d** append-only versions; `schemaVersion: 1` | `INTERNAL_CONFIDENTIAL` (env var names only, **zero secrets**) |

### 1.3 Vault Entities (4 Entities — ALL Classified `SECRET`)

| # | Entity | MongoDB Metadata Collection | Secrets Backend Slot & Envelope | Retention & Shredding |
| --- | --- | --- | --- | --- |
| 13 | `credential` | `vault_credentials` | `vault://den/credentials/{credentialId}/v{credVersion}` (`AES-256-GCM` ciphertext of `client_id` / `client_secret` / retiring OAuth1a) | Retain metadata 365d post-revoke; **crypto-shred ciphertext immediately** on revoke or OAuth 1.0a retirement (`retireBy: 2027-01-31`). |
| 14 | `connection` | `social_connections` (generalizes `x_oauth_connections`) | Links via `activeTokenVersion` (no ciphertext stored directly on connection doc) | `provider`, `featureEnabled` (`true` for `x`, `false` for 9 flagged stubs), `accountExternalId`, `accountHandle` (`@steerF0cus`), `scopes[]`, `status`, `accessTokenExpiresAt`, `lastUsedAt`, `budgetCapMicroUsd`. |
| 15 | `token-version` | `vault_token_versions` | `vault://den/connections/{connectionId}/tokens/v{tokenVersion}` (DEK-wrapped `{ access_token, refresh_token, scope }`, AAD=`connectionId:tokenVersion`) | Active (`partialFilterExpression: { status: "active" }` unique per connection); `superseded` slots purge after 24h grace; `revoked`/`compromised` shred immediately. |
| 16 | `audit` | `vault_audit_logs` | None (`immutable: true`, insert-only MongoDB role, `strict: "throw"`) | **730d** tamper-evident log (`seq`, `prevEntrySha256`, `entrySha256`, `hmacSha256`, `actorOpId`, `action`, `outcome`, `correlationId`, `traceId`). |

---

## 2. Distributed Computation, Idempotency & Single-Flight Refresh

### 2.1 End-to-End Idempotency & Outbox/Inbox Invariants

- **Stage Dedupe Keys (Unique MongoDB Indexes):**
  - `story_5n1k_drafts`: `{ storyId: 1, configVersionHash: 1, templateVersion: 1 }`
  - `voice_scripts`: `{ draftId: 1, scriptSha256: 1 }`
  - `audio_assets`: `{ scriptId: 1, voiceMode: 1, cfg: 1, steps: 1, seed: 1 }`
  - `video_assets`: `{ audioAssetId: 1, renderProfileSha256: 1 }`
  - `publish_jobs`: `{ dedupeKey: 1 }` (`sha256(channel:storyId:videoAssetId:actionKind)`) AND `{ idempotencyKey: 1 }`
  - `x_posts`: `{ publishJobId: 1, postRole: 1 }`
  - `spend_ledger_entries`: `{ idempotencyKey: 1 }`
- **Transactional Outbox + Durable Consumer Inbox:** Domain mutations + `event_outbox` inserts commit in one MongoDB `rs0` transaction. Every worker claims events by inserting `{ consumerGroup, eventId }` into `event_inbox_claims` (`unique: { consumerGroup: 1, eventId: 1 }`) before side effects; duplicate deliveries hit `E11000` and acknowledge without double-executing TTS, `ffmpeg`, or X HTTP requests.
- **Worker Back-Pressure & Retries:** Single-layer full-jitter exponential backoff (`base=2s`, `cap=60s`, `maxAttempts=5`; honor `429 Retry-After`) before DLQ (`event_dead_letters`). HTTP X client sets `maxRetries: 0`; ambiguous `5xx`/timeout transitions `publish_jobs` to **`uncertain`** and blocks blind auto-retry. `media-tts-worker` pauses broker consumption (`consumer.pause()`) while local concurrency semaphore slots (`1` on Mac/CI) are busy.

### 2.2 Single-Flight Distributed OAuth Refresh Lock & Fencing CAS

```mermaid
sequenceDiagram
  autonumber
  participant W1 as Worker A (Publish Preflight)
  participant W2 as Worker B (Metrics Poller)
  participant Lock as MongoDB runtime_leases
  participant Vault as SecretsBackend + vault_token_versions
  participant X as X /2/oauth2/token & /2/users/me

  Note over W1,W2: Both see accessTokenExpiresAt <= 90s at tokenVersion v
  W1->>Lock: findOneAndUpdate(unlocked|expired) -> $inc fencingEpoch, lease=30s
  Lock-->>W1: Lock Granted (lockToken, fencingEpoch)
  W2->>Lock: findOneAndUpdate -> Busy -> jittered backoff & re-read activeTokenVersion
  W1->>Vault: Decrypt active bundle v via DEK/KEK
  W1->>X: POST /2/oauth2/token (single upstream refresh)
  X-->>W1: New access_token + rotated refresh_token
  W1->>X: GET /2/users/me (verify expected account ID)
  W1->>Vault: Write encrypted v+1 slot -> stage vault_token_versions(status="staged")
  W1->>Vault: MongoDB TX: CAS swap social_connections(activeTokenVersion==v -> v+1) + retire v + activate v+1 + append audit
  W1->>Lock: Release lease matching lockToken & fencingEpoch
  W2->>Vault: Read bumped tokenVersion v+1 cleanly (0 duplicate X refresh calls)
```

- **Reuse Detection:** Any attempt referencing `tokenVersion < activeTokenVersion` or an upstream `invalid_grant` after rotation immediately marks `social_connections.status = "reauth_required"`, revokes all active/staged versions, shreds secret slots, and appends `reuse_detected` audit evidence.

### 2.3 Fail-Closed Budget Circuit Breaker (`$0.50` Test / `$2.80` Total)

1. If `x.dry_run === true` (default) or `LIVE_X_PUBLISH_ENABLED !== "true"`, adapter returns a deterministic `$0.00` `DryRunPublishReceipt` with zero network calls.
2. Before any live X API call, `BudgetCircuitBreakerPort` executes an atomic MongoDB `$expr` reservation checking `testSpentUsd + testReservedUsd + cost <= testCap` AND `totalSpentUsd + totalReservedUsd + cost <= totalCap`.
3. Any DB outage, ceiling breach, or `OPEN` breaker state fails closed (`429 budget_circuit_breaker_open`), tripping `P1` alert. Confirmed `2xx` settles `reserved -> spent`; `uncertain` network timeouts hold `reserved` until reconciled so retries cannot overspend.

---

## 3. Vault Cryptography, Non-Printing Import & 9-Scenario STRIDE Threat Model

### 3.1 Cryptographic Controls & Non-Printing `tokens.env` Import

- **Envelope Construction:** Every secret bundle generates a fresh CSPRNG 256-bit DEK (`crypto.randomBytes(32)`), encrypts payload JSON via `AES-256-GCM` (96-bit unique IV), and binds **AAD** = `canonicalJSON({ connectionId, provider, tokenVersion, kekVersion })`. DEK is wrapped by deployment-only `DEN_VAULT_KEK_PRIMARY` (or local OS Keychain / OpenBao Transit) — zero paid KMS and zero plaintext keys stored in DB or YAML.
- **No-Print One-Off Import (`Twelve-Factor XII`):** `docker compose run --rm --no-deps --env-file <chmod-600-tokens.env> app node dist/scripts/import-vault-secrets.js --provider x --from-env` verifies `0600` permissions + `git ls-files` non-tracking, reads secrets into memory buffers, encrypts into `v1`, verifies `/2/users/me` if online, zeroes buffers, and prints **redacted presence JSON only** (`{"provider":"x","status":"imported","tokenVersion":1}`).
- **Least-Privilege X OAuth 2.0 Scopes:** Require only `tweet.read`, `tweet.write`, `users.read`, `media.write`, `offline.access`; reject elevated/DM/follow scopes during callback validation.

### 3.2 Vault & Pipeline Threat Model

| ID | Threat (STRIDE) | Attack Vector | Mitigations & Controls | Fitness / Verification Test |
| --- | --- | --- | --- | --- |
| **T1** | **Secret Theft (DB / Logs / Errors)** | MongoDB snapshot, verbose SDK error, telemetry trace capturing token or KEK | DEK/KEK envelope (KEK outside DB); AAD binding; `redactSensitive()` + OTel redaction (`SECURITY_RBAC_TOKEN_MANAGEMENT.md`); `llm-5n1k-worker` lacks `SecretsBackend` & `VAULT_KEK` access. | Telemetry redaction test + DB inspection verifying zero plaintext tokens in MongoDB. |
| **T2** | **OAuth CSRF / Confused Deputy / Open Redirect** | Forged `/oauth/x/callback`, attacker substituting personal X account, tampered `Host`/`X-Forwarded-Host` | CSPRNG SHA-256 `state` in 10m TTL single-use store bound to authenticated operator `sessionId`; PKCE `S256`; exact `redirect_uri` derived solely from `$PUBLIC_BASE_URL`; `/2/users/me` asserts `EXPECTED_X_USER_ID`. | Replayed `state`, cross-session callback, wrong X ID, and forged host tests all fail `403`. |
| **T3** | **Concurrent Refresh Race** | Parallel publisher + metrics poller rotating single-use refresh token | Single-flight `runtime_leases` + `fencingEpoch` + MongoDB TX CAS on `activeTokenVersion` + coalesced waiters. | Concurrency test spawning `N=5` parallel refreshes asserts **1** upstream X token call. |
| **T4** | **Privilege Escalation / API & DOM Secret Leakage** | Stolen 3h JWT or XSS dumping Vault tokens from response or `localStorage` | `Cache-Control: no-store`; metadata-only DTO allow-list; WebAuthn step-up (`<= 300s`, single-use action-bound `jti`) + DPoP; strict CSP & `textContent` DOM updates. | Contract test + Playwright network/DOM assertion confirming 0 token strings in HTTP/DOM; stale step-up rejected `403`. |
| **T5** | **Audit Tampering** | Compromised code altering/deleting `vault_audit_logs` | Runtime DB user restricted to `insert`+`find`; `immutable: true` fields; SHA-256 hash-chain + `HMAC-SHA256` keyed separately from KEK. | `verify-vault-audit` test fails non-zero when 1 row is mutated/deleted. |
| **T6** | **Credential Leak to Git / PR / CI** | Staging `tokens.env`, `den_video.env`, `.env`, or PEM keys | Tight `.gitignore` (excluding `*secret*` source files); `chmod 600` local env; pre-commit/CI `gitleaks` + `check_repo_hygiene.mjs`; never `--no-verify`. | CI `Secret Scan` + `check_repo_hygiene.mjs` exit 0. |
| **T7** | **`@steerF0cus` Anonymity & EXIF Leak** | Personal identity, city, workstation path, or encoder tags in MP4, posts, or Vault audit | `ffmpeg -map_metadata -1 -fflags +bitexact` + `ffprobe` & `strings` QA gate; configurable `anonymity_hits()` DLP block; Vault uses opaque `op_<uuid>`. | Binary `ffprobe`/`strings` MP4 test + DLP unit/E2E assertions. |
| **T8** | **Runaway Spend / Retry Storm** | Retry loop exhausting X pay-per-call credits | `x.dry_run: true` default; `maxRetries: 0`; `uncertain` quarantine; atomic MongoDB two-phase `$0.50` / `$2.80` fail-closed breaker. | Concurrent reserve test at cap edge + DB outage test confirm `429 budget_circuit_breaker_open`. |
| **T9** | **LLM Prompt Injection Exfiltration** | Malicious scraped article instructing 5N1K stage to emit secrets or call Vault | `llm-5n1k-worker` has zero Vault credentials/network routes; scraped HTML treated purely as untrusted text; strict JSON schema validation + `hasInventedNumbers`. | `harness:guardrails` + unit prompt-injection fixture test (`editorialCommunication.ts`). |
