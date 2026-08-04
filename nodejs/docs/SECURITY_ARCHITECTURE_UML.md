# Security Architecture UML

Last updated: 2026-03-15

This document complements `SECURITY_RBAC_TOKEN_MANAGEMENT.md` with architecture and sequence views.

## 0) Security Operating Modes

| Mode | Main switches | Protection model |
| --- | --- | --- |
| Legacy dashboard/internal auth | `OAUTH2_DPOP_ENABLED=false` | Internal auth bearer token flow (`/authenticate`) is used for internal-protected operations. |
| OAuth2.1 + PKCE + DPoP | `OAUTH2_DPOP_ENABLED=true` + issuer/audience/JWKS | Request-level DPoP token proof and JWT verification on non-bypassed routes. |
| Local no-auth dev mode | UI no-auth + `OAUTH2_DPOP_ENABLED=false` | Allowed only for local development; protected-route expectations are intentionally relaxed. Must not be used for shared/staging/prod environments. |

Route inventory and auth notes are maintained in:

- `API_CATALOGUE.md`

## 1) Security Context

```mermaid
flowchart LR
    User["User (Browser)"] --> UI["UI SPA Service"]
    UI --> IdP["Keycloak IdP (OIDC/OAuth2.1)"]
    UI --> API["Node API"]
    API --> JWKS["IdP JWKS Endpoint"]
    API --> Replay["DPoP Replay Store (in-memory TTL)"]
    API --> RuntimeAdmin["Runtime Admin Service"]
    RuntimeAdmin --> Secrets["RuntimeSecret (encrypted DB records)"]
    API --> InternalAuth["Internal Auth Boundary"]
    InternalAuth --> Sessions["InternalAuthSession (DB lifecycle state)"]
```

## 2) OAuth2.1 + PKCE + DPoP Login Flow

```mermaid
sequenceDiagram
    participant Browser as Browser SPA
    participant IdP as Keycloak
    participant API as Node API

    Browser->>Browser: Generate PKCE verifier/challenge + DPoP keypair
    Browser->>IdP: Authorization Code request (PKCE)
    IdP-->>Browser: Redirect with authorization code
    Browser->>IdP: Token exchange + DPoP proof
    IdP-->>Browser: Access token (cnf.jkt) + refresh token
    Browser->>API: Authorization: DPoP <token> + DPoP proof
    API->>IdP: Validate JWT signature (JWKS)
    API->>API: Verify htm/htu/ath/iat/jti + cnf.jkt binding
    API-->>Browser: Authorized API response
```

## 3) Internal Admin Secret Lifecycle

```mermaid
sequenceDiagram
    participant Ops as Operator
    participant Script as init:dummy-admin
    participant Runtime as RuntimeAdmin Service
    participant DB as RuntimeSecret

    Ops->>Script: Run with admin username/password input
    Script->>Runtime: updateConfig(INTERNAL_AUTH_USERNAME)
    Script->>Runtime: setSecret(INTERNAL_AUTH_PASSWORD_HASH)
    Script->>Runtime: setSecret(INTERNAL_AUTH_JWT_SECRET)
    Runtime->>DB: Encrypt + persist secret envelope
    Runtime-->>Script: masked previews only
    Script-->>Ops: success metadata (no secret plaintext)
```

## 4) RBAC Enforcement Boundary

```mermaid
flowchart TD
    Token["Access Token (roles + scopes)"] --> Gate["OAuth/DPoP Guard Middleware"]
    Gate --> ScopeCheck["Scope Validation"]
    ScopeCheck --> Route["Route Handler"]
    Route --> Domain["Application Service Boundary"]
```

Current enforcement:

1. Signature, issuer, audience validation.
2. DPoP proof binding and replay checks.
3. Required scopes via `OAUTH2_REQUIRED_SCOPES_CSV`.

Per-route role matrix remains documented policy and should be enforced with route-level guards.

## 5) Guardrail Alignment

1. Secrets are persisted via encrypted `RuntimeSecret` records; no plaintext secret responses.
2. `RUNTIME_SECRETS_MASTER_KEY` must come from shell/secret manager, not `.env`.
3. Admin bootstrap script avoids local secret file writes and avoids plaintext secret logs.
4. Internal auth tokens are short-lived and session-tracked (`jti`) for revocation.

## 6) Log-Driven Security Observations (2026-03-15)

Observed in runtime artifacts:

1. Missing runtime secret master key at boot:
   - `.runtime/dashboard-only.log` contains:
     - `runtime_secrets_hydration_skipped_missing_master_key`
     - `runtime_secret_bootstrap` with `loaded=0, failed=2`
   - Impact: encrypted secrets remain unavailable in process memory until key is provided.
2. DPoP mode request failures in prior live runs:
   - Common API reject detail: `Authorization must use DPoP scheme`.
   - Impact: bearer-token clients fail hard when DPoP mode is enabled.
3. OIDC scope mismatch during bootstrap in prior live runs:
   - Common error: `OIDC error: Invalid scopes: openid profile email offline_access`.
   - Impact: login/register flow can fail before token issuance.

Required operational response:

1. Run startup preflight that fails fast for missing `RUNTIME_SECRETS_MASTER_KEY` when secrets are required.
2. Keep API/SPA auth mode flags aligned (DPoP on both sides, or both off in local no-auth mode).
3. Keep Keycloak client scope configuration aligned with requested scopes.

### Per-news AI Publishing Boundary

1. An explicit item approval is required before agent execution or any X side effect.
2. Prompt and response policy checks reject secret-like literals; final output checks also reject email/phone PII.
3. Optional image context is accepted only from public HTTPS URLs after DNS/private-network and sensitive-query validation.
4. `posted_news` stores rewritten public content and compact policy hashes/decisions only; credentials and raw provider requests remain runtime-only.
5. A durable reservation precedes X publication. Ambiguous network outcomes become `uncertain` and block automatic retries to prevent duplicate disclosure/posts.

## 7) Diagram Source Files (PlantUML)

Mermaid diagrams above have PlantUML source companions:

1. `diagrams/security-auth-flow.puml`
2. `diagrams/security-auth-flow.uml`
3. `diagrams/architecture-system-context.puml`
4. `diagrams/architecture-system-context.uml`
5. `diagrams/news-x-publishing.puml`
6. `diagrams/news-x-publishing.uml`
