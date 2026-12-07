# ADR-0022: 5N1K Turkish Media/X Pipeline, Social Credentials Vault & 5-Screen Dashboard Platform

## Status

Proposed — **Phase 0 BDAT Gate** (`DEN-94` / `DEN-95`, 2026-12-07 Asia/Dubai).  
Requires signed `APPROVE` comments from all four BDAT architects (`business-architect`, `data-architect`, `application-architect`, `technology-architect`) on Kaneo `DEN-94` and this ADR PR before any implementation sub-task (`DEN-96`–`DEN-100`) moves to `in-progress`.

---

## 1. Context & Ranked Architectural Drivers

`daily-ev-news-agent` already enforces MongoDB replica-set persistence (`ADR-0010`), governed eventing (`EVENTING_MONGODB_GUARDRAILS.md`), OAuth 2.1 + DPoP with WebAuthn passkeys (`nodejs/docs/SECURITY_RBAC_TOKEN_MANAGEMENT.md`), and two-step HITL X dry-run publishing (`X_OAUTH2_PUBLISHING.md`, `ADR-0016`, `ADR-0017`, `ADR-0021`). Extending DEN for `DEN-94` introduces:

1. A post-ranking, pre-publisher **5N1K Turkish rewrite + 15–45s spoken script stage** running exclusively on free local **Ollama** (`editorial-communication-v1` + Türkiye grounding without invented approvals).
2. Config-driven **`den-voice-synth` TTS + `ffmpeg` video assembly** (`DEN_VIDEO_*` overrides, metadata-stripped `1280x720` MP4 <= 45s).
3. A **provider-agnostic Social Credentials Vault** (`credential`, `connection`, `token-version`, `audit` classified `SECRET`), with **X OAuth 2.0 + PKCE** in Increment 1 and nine feature-flagged platform stubs (`youtube`, `meta_instagram`, `meta_facebook`, `linkedin`, `tiktok`, `threads`, `bluesky`, `mastodon`, `telegram`).
4. An **outbox-backed X publisher** (`dry-run` default) supporting chunked video upload (`INIT`/`APPEND`/`FINALIZE`), URL-free main post, reply-with-source (one URL), 24h poll, own-post metrics, single-flight OAuth2 refresh, and a fail-closed USD budget circuit breaker (`test_cap_usd: 0.50`, `total_cap_usd: 2.80`).
5. A **five-screen Turkish-first dashboard redesign** (`Yapılandırma` / Config, `Haber Hattı` / Story pipeline, `Onay ve Yayın` / HITL Publish, `Yayınlananlar` / Published, `Kasa` / Vault) with dark/light semantic tokens, WCAG 2.2 AA compliance, and Playwright + `@axe-core/playwright` + passkey verification, without breaking cumulative MVP-1/MVP-2 regressions.

### Ranked Quality Attributes (Measurable)

| Rank | Characteristic | Target / Constraint |
| --- | --- | --- |
| 1 | **Secret Confidentiality & Least Privilege** | `0` plaintext secrets in MongoDB, config YAML, API responses, DOM, telemetry, or git (`gitleaks` exit 0); WebAuthn step-up (`<= 300s`) for vault mutations. |
| 2 | **Idempotency & Refresh Safety** | `<= 1` upstream X OAuth2 refresh call across `N` concurrent workers; `0` duplicate posts on retry or `uncertain` network outcomes. |
| 3 | **Budget & Spend Integrity** | `0` paid LLM or paid KMS spend; hard fail-closed budget breaker before `$0.50` test cap / `$2.80` total cap. |
| 4 | **Persona Anonymity (`@steerF0cus`)** | `0` personal owner identifiers in copy, VAULT metadata, OTel attributes, or media container tags (`strip_metadata: true`). |
| 5 | **Twelve-Factor & Resource Parity** | 12/12 checks PASS; full smoke stack fits inside `<= 3 GiB` DinD CI cap and `<= 8 GB` local Docker cap (`mac_guard.sh` ok). |
| 6 | **Operator Flow & Accessibility** | 5 Turkish-first screens usable at `360px` and `1280px`; `0` critical/serious axe WCAG 2.2 AA violations; cumulative test coverage `>= 85%`. |

---

## 2. Options Considered & Harmonized Architecture Decisions

| Option | Strengths | Rejection / Trade-off Rationale |
| --- | --- | --- |
| **A. Single Monolith Container (Node + Python TTS + Local Disk State)** | Zero IPC hop | **Rejected:** Long TTS/video renders starve Node HTTP event loop; local disk breaks Twelve-Factor VI/VIII scalability and exposes vault KEK env vars to untrusted LLM/media code. |
| **B. Full Microservices + Mandatory Containerized OpenBao + Dedicated MinIO in Every CI Run** | Maximum physical isolation | **Rejected as mandatory CI baseline:** OpenBao (~350–512 MiB) + MinIO + Redpanda + MongoDB + Playwright pushes peak RSS past the 3 GiB DinD CI ceiling. Retained via ports (`SecretsBackendPort`, `MediaObjectStorePort`). |
| **C. Selected: Two-Quantum Modular Core + Port-Abstracted Backends** | Fits 3 GiB DinD CI & 8 GB Mac; strict Vault/LLM isolation; horizontal worker scaling; zero paid KMS/LLM | Requires explicit hexagonal port boundaries (`SecretsBackendPort`, `MediaObjectStorePort`, `EventBusPort`, `SocialAuthProvider`) and one transactional MongoDB coordinator. |

### Binding Cross-BDAT Harmonization Decisions

1. **Dual-Quantum Execution (`ControlQuantum` + `MediaQuantum`):**
   - **Node.js/TypeScript Control Plane** owns API/UI BFF, ingestion, 5N1K Ollama orchestration, HITL approval, Social Credentials Vault, outbox publisher, and spend ledger.
   - **Python Worker Quantum (`den-voice-synth` + `ffmpeg`)** consumes `den.media.render` jobs via `EventBusPort` / MongoDB outbox, renders audio/video inside bounded `/tmp` `tmpfs`, strips metadata (`-map_metadata -1 -fflags +bitexact`), verifies via `ffprobe` + anonymity scan, and writes immutable media bytes to `MediaObjectStorePort`. It receives **zero** Vault DB credentials or `VAULT_KEK` env vars.
2. **Port-Abstracted Backing Services (Twelve-Factor Parity):**
   - **`SecretsBackendPort`:** Defaults to **Envelope AES-256-GCM** (per-secret 256-bit CSPRNG DEK + env-only KEK / optional local OS Keychain wrapper) with `OpenBaoTransitAdapter` selectable via `VAULT_BACKEND=openbao` (`$OPENBAO_ADDR`). Zero paid KMS.
   - **`EventBusPort`:** Works over **Kafka/Redpanda (`EVENT_BROKER_PROVIDER=kafka`)** or **RabbitMQ (`rabbitmq`)** per `EVENTING_MONGODB_GUARDRAILS.md`, backed identically by MongoDB `event_outbox` + durable `event_inbox_claims`.
   - **`MediaObjectStorePort`:** Supports **`minio`/`s3` (`$MINIO_ENDPOINT`)** for multi-worker Compose/cloud deployments and **`local-fs` bind volume** inside low-memory 3g-DinD CI smoke.
3. **Configuration Env Naming & Identity Alignment:**
   - Canonical config overrides use `DEN_VIDEO_<SECTION>__<KEY>` (`load_config.py`), while accepting single-underscore aliases named in acceptance criteria (e.g., `DEN_VIDEO_VOICE_MODE` -> `DEN_VIDEO_VOICE__MODE`, `PUBLISHER_MODE` -> `x.dry_run`).
   - Target brand identity (`EXPECTED_X_USERNAME` = `steerF0cus`, `EXPECTED_X_USER_ID` = `1499432969290792966`) is **env-configured** rather than hardcoded, allowing deliberate transition from prior `ev_news_editorial` fixtures without weakening identity-drift verification.
4. **Passkey Step-Up Freshness:**
   - Mutating Vault actions (`Connect`, `Reconnect`, `Revoke`, `Import`), budget resets, and switching `dry-run` -> `live` require a recent WebAuthn passkey step-up assertion (`STEPUP_FRESHNESS_SECONDS=300` default, single-use `jti` bound to `{ action, connectionId }`).

---

## 3. C4 Context & Container Diagrams

### 3.1 C4 System Context

```mermaid
flowchart LR
  Op["Editorial Operator & Channel Owner<br/>(WebAuthn Passkey + DPoP/Bearer)"] -->|"HTTPS ($PUBLIC_BASE_URL)"| System["DEN 5N1K Media, Vault & X Platform"]
  Sources["Official EV & RSS Feeds<br/>(RDW, ecologie.gouv.fr, ETSC, heise, Autoweek NL)"] -->|"Scheduled HTTP/RSS Poll"| System
  System -->|"Free Local Inference ($OLLAMA_BASE_URL)"| Ollama["Local Ollama LLM<br/>(editorial-communication-v1)"]
  System -->|"OAuth 2.0 PKCE + Media Upload + Posts/Polls/Metrics"| XAPI["X API v2 & OAuth2 AS<br/>(@steerF0cus / 1499432969290792966)"]
  System -.->|"Feature-Flagged Dry-Run Stubs (Future)"| SocialStubs["YouTube / IG & FB (Meta Graph) / LinkedIn /<br/>TikTok / Threads / Bluesky / Mastodon / Telegram"]
  System -->|"Redacted OTLP Telemetry"| Obs["Observability Stack<br/>(OTel Collector, Prometheus, Loki, Tempo)"]
```

### 3.2 C4 Container Diagram

```mermaid
flowchart TB
  subgraph Edge["Presentation & API Boundary"]
    UI["Dashboard SPA (5 Turkish-First Workspaces)<br/>Config | Story Pipeline | HITL | Published | Vault"]
    API["Web/API & Vault BFF (Node/TS)<br/>Binds 0.0.0.0:$PORT, DPoP + Passkey Step-Up"]
  end

  subgraph Workers["Stateless Idempotent Workers (Twelve-Factor VIII)"]
    W_Ingest["ingest-worker<br/>(Crawl + Dedupe + Rank)"]
    W_LLM["llm-5n1k-worker<br/>(Ollama 5N1K + Script; NO Vault Access)"]
    W_Media["media-tts-worker<br/>(Python den-voice-synth + ffmpeg + EXIF strip)"]
    W_Pub["outbox-publisher-worker<br/>(X OAuth2 + Budget Breaker + Dry-Run Default)"]
  end

  subgraph Backing["Env-Bound Backing Services"]
    Mongo[("MongoDB rs0<br/>Entities, Outbox, Inbox Claims,<br/>Leases, Spend Ledger, Vault Metadata")]
    Bus[["EventBusPort<br/>(Kafka/Redpanda or RabbitMQ)<br/>Stage Topics + DLQ"]]
    Redis[("Redis<br/>Rate-Limit & Multi-Replica<br/>DPoP Replay Cache")]
    Obj[("MediaObjectStorePort<br/>(MinIO/S3 or Local Volume)<br/>WAV, MP4, Slide PNG, SRT")]
    VaultPort["SecretsBackendPort<br/>(AES-256-GCM + Env/Keychain KEK<br/>or Self-Hosted OpenBao)"]
  end

  UI -->|"HTTPS + Bearer/DPoP + WebAuthn Step-Up"| API
  API --> Mongo
  API --> Redis
  API --> VaultPort
  API -->|"Signed Stream"| Obj

  W_Ingest --> Bus
  W_Ingest --> Mongo
  Bus --> W_LLM --> Bus
  W_LLM --> Mongo
  Bus --> W_Media --> Bus
  W_Media --> Obj
  W_Media --> Mongo
  Bus --> W_Pub
  W_Pub --> Mongo
  W_Pub --> Obj
  W_Pub --> VaultPort
```

---

## 4. Business Capability, Value-Stream Fit & Bounded Contexts

```
[1. Ingest] -> [2. Dedupe/Rank] -> [3. 5N1K Rewrite (Ollama)] -> [4. Voice Script (15-45s)] -> [5. TTS Audio] -> [6. Video + Metadata Strip] -> [7. HITL Approval] -> [8. Outbox Publish (dry-run)] -> [9. Metrics & Spend Breaker]
```

| Bounded Context | Owning Entities | Upstream / Downstream Contract | Core Business Invariant |
| --- | --- | --- | --- |
| **News Ingestion & Curation** | `source`, `item`, `story` | Publishes ranked `story` (`min_sources >= 2`, `require_official_when_available`) | `robots.txt` respected; RSS fallback active; scraped text treated as untrusted data. |
| **5N1K Editorial & Media Production** | `5N1K draft`, `script`, `audio asset`, `video asset`, `config version` | Consumes `story`; emits immutable draft + stripped `.mp4` + `configVersion` | **Free Ollama only**; `no_invented_numbers`; `no_invented_local_approvals`; `15-45s` script; **zero Vault access**. |
| **HITL Governance & X Publishing** | `publish job`, `X post`, `metrics`, `spend ledger` | Reads approved draft/video; acquires active token from Vault via ACL port | **`dry-run` default**; `url_in_main_post: false`; owner-only `live` switch; single attempt (`uncertain` blocks retry); breaker `$0.50/$2.80`. |
| **Social Credentials Vault** | `credential`, `connection`, `token-version`, `audit` (all `SECRET`) | Serves decrypted token briefly to Publisher port; driven by Passkey-gated `Vault` API | Ciphertext isolated from MongoDB & UI/logs; single-flight refresh CAS; `0` owner PII in metadata. |

---

## 5. Dashboard UI/UX Blueprint (5 Turkish-First Screens)

- **Ownership:** Assigned to `application-architect` (`DEN-96`), co-designed with `business-architect` (Lean UX outcomes & Turkish-first copy), integrated by `den-agent` after Phase 0 gate.
- **Navigation Consolidation + Compatibility:** Top-level Turkish-first tab bar (`role="tablist"`) hosts 5 primary workspaces while preserving all 22 legacy `data-tab` / `#tab-*` anchors inside a collapsible `Gelişmiş (Diğer Ekranlar)` drawer and retaining every DOM ID/attribute asserted by `dashboardHitlPublishingUi`, `dashboardSecretVaultUi`, `dashboardPasskeyAuthUi`, `dashboardXOAuthUi`, and existing Selenium/Playwright suites:
  1. **`Yapılandırma` (`Config`):** Non-secret YAML/env schema (`sources`, `editorial-communication-v1` rules, `den-voice-synth` knobs, X poll/hashtags/budget caps, `dry-run` toggle). Rejects secret-like values.
  2. **`Haber Hattı` (`Story pipeline`):** Stage stepper (`Toplama -> 5N1K Ollama -> Ses Metni -> Kızagan TTS -> Video QA -> Onay Kuyruğu`) showing evidence links, Türkiye grounding check, anonymity QA status, and inline 15–45s video preview.
  3. **`Onay ve Yayın` (`HITL Publish`):** Two-step publishing desk (`X taslağını hazırla` -> `pending_approval` with `contentHash` -> `Passkey ile kilidi aç` -> `Bu metni onayla ve X'te yayınla`), `DRY RUN` banner, URL-free main post + 24h poll + source reply preview.
  4. **`Yayınlananlar` (`Published`):** Immutable publication history (`dry_run_completed`, `posted`, `uncertain`, `failed`), main/reply links via `safeExternalHref()`, 24h poll results, own-post metrics (`own_post_read`), and real-time Spend Ledger (`$X.XX / $2.80`).
  5. **`Kasa` (`Vault`):** Passkey step-up (`<= 300s`) + OAuth 2.0 PKCE `Bağla` / `Yenile` / `Bağlantıyı Kes` for X (`@steerF0cus`), metadata-only view (`scopes`, `expiresAt`, `lastUsedAt`, `tokenVersion`, OAuth 1.0a retirement notice — **never token strings**), 9 feature-flagged stub cards, plus preserved write-only secrets table (`#secretsTable`).
- **Design System & Accessibility:** Semantic light (`#f5f6f4`/`#ffffff`) and dark (`#0b1220`/`#111a2e`) tokens, `>= 4.5:1` contrast, `>= 44px` mobile touch targets, `role="status"` live announcements, strict `textContent` rendering, Playwright + `@axe-core/playwright` across `360px` & `1280px` viewports.

---

## 6. OAuth 1.0a Retirement Plan & Secret-Zero Onboarding

X OAuth 1.0a is disabled for new applications and retires **31 Jan 2027**. DEN mandates OAuth 2.0 + PKCE (`offline.access`, `tweet.read`, `tweet.write`, `users.read`, `media.write`) only:

| Milestone | Target Date | Deliverable & Verification |
| --- | --- | --- |
| **M1: Freeze & Flag** | **10 Dec 2026** | Block new OAuth 1.0a credential creation in Vault (`410 Gone`); surface legacy deprecation banner in `Kasa` UI; verify non-printing CLI import (`import-vault-secrets`) supports OAuth 2.0 env/`tokens.env` cleanly. |
| **M2: OAuth 2.0 Media Cutover** | **31 Dec 2026** | Verify X v2 media upload (`INIT`/`APPEND`/`FINALIZE`) + reply-with-source + 24h poll + own-post metrics end-to-end under OAuth 2.0 User Context (dry-run + explicit owner-authorized canary). |
| **M3: Hard Removal** | **15 Jan 2027** | Remove legacy OAuth 1.0a signer paths (`xPublisher.ts`), revoke legacy OAuth 1.0a records (`status: "revoked"` + crypto-shred ciphertext), add boot guard failing startup if OAuth 1.0a env keys remain set. |
| **External Cutoff** | **31 Jan 2027** | 16-day safety margin completed before upstream X OAuth 1.0a shutdown. |

---

## 7. Twelve-Factor Compliance Table (Phase 0 Target Architecture)

| Factor | Status | Architecture Evidence & Planned Verification |
| --- | --- | --- |
| **I. Codebase** | PASS | Single git repo, branch-per-card PRs, identical codebase across dev/CI/prod. |
| **II. Dependencies** | PASS | `package-lock.json` & pinned Python TTS deps; all container images pinned `@sha256:<64-hex>` via `supply-chain:guardrails`. |
| **III. Config** | PASS | Only env/YAML non-secret defaults (`den_video.config.yaml`); overrides via `DEN_VIDEO_*`; secrets referenced solely by env var name; `ci/twelve-factor` PASS. |
| **IV. Backing Services** | PASS | MongoDB (`$MONGODB_URI`), Redis (`$REDIS_URL`), Kafka/RabbitMQ (`$KAFKA_BROKERS_CSV`), Ollama (`$OLLAMA_BASE_URL`), Object Store (`$MINIO_ENDPOINT`), OpenBao (`$OPENBAO_ADDR`) attached by env URL. |
| **V. Build, Release, Run** | PASS | Multi-stage Docker build pre-compiles `dist/`; immutable image + runtime env; zero runtime installs. |
| **VI. Processes** | PASS | Stateless API & workers; `/tmp` ephemeral `tmpfs` cleaned in `finally`; DPoP & OAuth refresh state externalized to Redis/MongoDB. |
| **VII. Port Binding** | PASS | Web/API binds `0.0.0.0:$PORT`; external URLs and OAuth callbacks constructed exclusively via `publicUrl()` from `$PUBLIC_BASE_URL`. |
| **VIII. Concurrency** | PASS | Separate process types (`app`, `ingest-worker`, `llm-5n1k-worker`, `media-tts-worker`, `outbox-publisher-worker`); TTS/video partitioned horizontally by `storyId`. |
| **IX. Disposability** | PASS | Graceful `SIGTERM` (`stop_grace_period: 15s`), lease release, transactional outbox + durable consumer inbox idempotency. |
| **X. Dev / Prod Parity** | PASS | Compose uses MongoDB `rs0`, Redpanda/Kafka, Redis, and Ollama/MinIO (explicitly tagged `dry-run` adapters for unapproved external publishing). |
| **XI. Logs** | PASS | Unbuffered JSON lines to stdout/stderr with W3C `traceId` & redacted attributes; zero file loggers or plaintext secret logs. |
| **XII. Admin Processes** | PASS | Migrations, DLQ replay, and `tokens.env` vault import run strictly as one-off CLI containers (`docker compose run --rm --no-deps app ...`). |

---

## 8. Implementation Order, Cumulative Regression & Companion Specification

- **Detailed Entity, Distributed & Security Spec:** `docs/architecture/DEN-95-DATA-DISTRIBUTED-THREAT-MODEL.md`
- **Post-Gate Sequence:** `DEN-97` (Vault — unblocks publisher) -> `DEN-98` (5N1K Ollama + voice script) & `DEN-99` (`den-voice-synth` TTS/video) -> `DEN-96` (5-Screen Turkish-First Dashboard UI/UX) -> `DEN-100` (Outbox X Publisher, `dry-run` default).
- **Cumulative Regression Invariant:** Every subsequent PR must extend `regression/MVP-3.manifest`, preserve all MVP-1 (`DEN-J1`, `DEN-S1`, `DEN-S2`), MVP-2 (`DEN-J7-APPROVE`), Selenium, Playwright+axe, `dashboardHitlPublishingUi`, `dashboardSecretVaultUi`, and `dashboardPasskeyAuthUi` contracts with `>= 85%` coverage, zero deleted/weakened assertions, and clean `gitleaks`.
