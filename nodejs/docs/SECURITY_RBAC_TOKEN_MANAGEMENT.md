# Security: RBAC and Token Management

Last updated: 2026-02-26

## Purpose

This document defines the security model for the Node API with:

1. OAuth 2.1 Authorization Code + PKCE for SPA login.
2. DPoP-bound access tokens for API calls.
3. RBAC policy model (roles + scopes) for authorization boundaries.
4. Token lifecycle controls (issue, refresh, replay protection, revocation handling).

## Security Modes

The platform currently supports two auth modes:

1. Legacy internal admin bearer auth for platform-secret/config routes.
2. OAuth2.1 + DPoP API auth for general API routes when enabled.

OAuth2.1 + DPoP is controlled by:

- `OAUTH2_DPOP_ENABLED=true`
- `OAUTH2_ISSUER_URL`
- `OAUTH2_AUDIENCE`
- `OAUTH2_JWKS_URI` or `OAUTH2_JWKS_JSON`

Related implementation:

- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/security/oauthDpop.ts`
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/routes/api.ts`
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/src/config/env.ts`
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/SECURITY_ARCHITECTURE_UML.md`
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/API_CATALOGUE.md`

Diagram sources:

- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/diagrams/security-auth-flow.puml`
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/docs/diagrams/security-auth-flow.uml`

## DPoP Validation Rules

For protected routes, the API requires:

1. `Authorization: DPoP <access_token>`
2. `DPoP: <proof_jwt>`
3. Access token verified against issuer/audience/JWKS.
4. `cnf.jkt` claim in access token.
5. Proof key thumbprint must match `cnf.jkt`.
6. Proof `ath` must match SHA-256 hash of access token.
7. Proof `htu` and `htm` must match request URL and method.
8. Proof `iat` must be in allowed skew window.
9. Proof `jti` replay is blocked for TTL window.

Bypass routes (default):

- `/health`
- `/health/verbose`

## SPA Token Lifecycle Manager

The SPA auth/token lifecycle is implemented in:

- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/ui/src/auth/oauthClient.ts`
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/ui/src/auth/tokenManager.ts`

Lifecycle behavior:

1. Login/registration starts OIDC auth code flow with PKCE.
2. SPA stores transient transaction state (`state`, `code_verifier`, DPoP keypair).
3. Callback exchanges code for tokens using DPoP proof at token endpoint.
4. Token state is persisted in `sessionStorage` for browser-session scope.
5. Before API calls, manager checks token expiry threshold.
6. If near expiry, manager uses refresh token to renew access token.
7. For each API request, manager generates per-request DPoP proof.
8. If server returns `DPoP-Nonce`, manager retries with nonce-bound proof.
9. On auth failure and refresh availability, manager retries once after refresh.
10. Logout clears session state and redirects to OIDC logout endpoint.

## RBAC Model

RBAC is enforced as claim-driven policy from access token scopes and roles.

### Roles

Recommended realm/client roles:

1. `platform_admin`
2. `ops_operator`
3. `news_editor`
4. `analyst_readonly`

### Scopes

Recommended API scopes:

1. `news.read`
2. `news.write`
3. `pipeline.run`
4. `sources.manage`
5. `cpo.manage`
6. `scheduler.manage`
7. `admin.config`
8. `admin.secrets`

### Route Policy Matrix

| Route group | Minimum scope | Typical roles |
| --- | --- | --- |
| `/articles*`, `/article-variants*`, `/health*` | `news.read` (health can be public) | `analyst_readonly`, `news_editor`, `platform_admin` |
| `POST /pipeline/run`, pipeline mutating ops | `pipeline.run` | `ops_operator`, `platform_admin` |
| `/sources*` mutating ops | `sources.manage` | `ops_operator`, `platform_admin` |
| `/cpo-pricing-engine*` mutating ops | `cpo.manage` | `ops_operator`, `platform_admin` |
| `/scheduler/jobs*` mutating ops | `scheduler.manage` | `ops_operator`, `platform_admin` |
| `/system/config*` | `admin.config` | `platform_admin` |
| `/system/secrets*` | `admin.secrets` | `platform_admin` |

## Current Enforcement Status

Current code (2026-02-26) enforces:

1. OAuth token verification (`iss`, `aud`, signature).
2. DPoP binding and replay controls.
3. Required global scopes from `OAUTH2_REQUIRED_SCOPES_CSV`.

Current code does not yet enforce per-route role matrix automatically.
Per-route RBAC guards should be added as route middleware for strict production policy.

## Keycloak Configuration Notes

Reference bootstrap config:

- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/deploy/keycloak/realm-daily-ev.json`

Minimum requirements:

1. Public SPA client with standard flow and PKCE S256.
2. API audience mapper so access tokens include `aud=daily-ev-api`.
3. Registration enabled if self-signup is required.
4. Optional client scopes and role mappings per policy matrix.

## Operational Controls

1. Keep access token TTL short; use refresh tokens with rotation policy.
2. Revoke sessions in IdP on incident response.
3. Rotate signing keys per IdP policy; API uses JWKS to pick active key.
4. Monitor `oauth_dpop_auth_rejected` logs for abuse/replay patterns.
5. Keep `OAUTH2_BYPASS_PATHS_CSV` minimal.
6. Do not store secrets in source configs; use runtime secrets APIs.
7. Use `npm run init:dummy-admin` for local bootstrap; it stores secrets in encrypted runtime secret storage and avoids plaintext secret file output.

## Validation and Tests

Security tests include:

- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/oauthDpopAuth.test.ts`
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/internalAuthApi.test.ts`
- `/Users/alicopur/Documents/GitHub/daily-ev-news-agent/nodejs/tests/internalAuthUnit.test.ts`

Guardrails:

- `node /Users/alicopur/Documents/GitHub/daily-ev-news-agent/scripts/verify_principles.mjs`
