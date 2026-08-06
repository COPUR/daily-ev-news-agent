# Security: RBAC and Token Management

Last reviewed: 2026-08-06

## Purpose

The API supports OAuth 2.1 Authorization Code with PKCE and DPoP for the SPA,
plus a short-lived internal administrator token boundary for local/admin
operations. These mechanisms authenticate and authorize callers; neither model
output nor dashboard state can grant itself privileges.

![Authentication and secret flow](diagrams/rendered/SecurityAuthFlow.svg)

## Security modes

| Mode | Configuration | Behavior |
| --- | --- | --- |
| Internal admin | `OAUTH2_DPOP_ENABLED=false` | Public/local routes remain available; platform config, secrets, scheduler, and catalog administration use internal token policy where configured |
| OAuth + DPoP | `OAUTH2_DPOP_ENABLED=true` plus issuer/audience/JWKS | All non-bypassed API routes require a valid issuer token and matching DPoP proof; internal-admin checks still apply to their protected operations |

The default OAuth bypass is limited to `/health` and `/health/verbose`.
Implementation: [`../src/security/oauthDpop.ts`](../src/security/oauthDpop.ts),
[`../src/services/internalAuth.ts`](../src/services/internalAuth.ts), and
[`../src/routes/platformAdmin.ts`](../src/routes/platformAdmin.ts).

## DPoP validation

Protected requests require:

1. `Authorization: DPoP <access-token>` and a `DPoP` proof JWT;
2. issuer, audience, signature, and time claim validation through configured
   JWKS material;
3. access-token `cnf.jkt` matching the proof key thumbprint;
4. proof `ath`, `htu`, and `htm` matching the token, URL, and method;
5. bounded proof `iat` and a unique `jti` within the in-memory replay TTL;
6. all globally configured `OAUTH2_REQUIRED_SCOPES_CSV` scopes.

Production instances must share replay protection or enforce an equivalent
gateway policy before scaling API replicas; an in-memory replay cache protects
only one process.

## Internal token lifecycle

Internal authentication verifies the stored password hash, issues a short-lived
JWT, and persists its lifecycle in MongoDB `internal_auth_tokens`. Authorization
checks validate signature, expiry, `jti`, username, active state, and revocation.
Logout/revocation updates the authority record. Secrets are separate encrypted
envelopes in `runtime_secrets` and list APIs return masked metadata only.

The application never persists plaintext passwords, provider credentials, raw
tokens, or the runtime-secret master key. Keep the master key in an external
workload secret boundary and rotate it through a controlled re-encryption plan.

## RBAC policy

Recommended roles are `platform_admin`, `ops_operator`, `news_editor`, and
`analyst_readonly`. Recommended scopes are `news.read`, `news.write`,
`pipeline.run`, `sources.manage`, `cpo.manage`, `catalog.manage`,
`scheduler.manage`, `admin.config`, and `admin.secrets`.

| Route group | Recommended scope | Typical roles |
| --- | --- | --- |
| Article, post, newsletter, and read-only health views | `news.read` | analyst, editor, administrator |
| Newsletter/article mutations and explicit publication | `news.write` plus server-side approval policy | editor, administrator |
| Pipeline mutations | `pipeline.run` | operator, administrator |
| Source mutations | `sources.manage` | operator, administrator |
| CPO mutations | `cpo.manage` | operator, administrator |
| Catalog import/migration/rollback | `catalog.manage` plus internal actor attribution | administrator |
| Scheduler mutations | `scheduler.manage` | operator, administrator |
| Runtime config | `admin.config` | administrator |
| Runtime secrets | `admin.secrets` | administrator |

The current OAuth middleware enforces configured global scopes, not the complete
per-route matrix above. Production cutover therefore requires route-specific
scope middleware (or equivalent gateway authorization), negative tests for each
role, and an ADR for policy ownership. Catalog routes separately require an
attributable internal actor by default; the header-only override is local-only.

## SPA token lifecycle

The SPA generates PKCE/DPoP key material, preserves transient authorization
state in browser-session storage, exchanges the code, refreshes before expiry,
generates a proof per request, handles DPoP nonce retry, and clears session state
on logout. It must not write tokens to logs, persistent local storage, URLs, or
analytics. See `ui/src/auth/` for the browser adapter.

## Operational controls

- Keep access-token and internal-token TTLs short; revoke sessions during
  incident response.
- Rotate IdP signing keys and secret-encryption keys under audited procedures.
- Keep bypass paths minimal and alert on DPoP rejection/replay patterns.
- Use TLS end-to-end and separate identities for MongoDB, broker, cache, search,
  model, backup, and deployment access.
- Treat publication, secrets, catalog administration, migrations, and
  infrastructure mutation as explicit human-authorized operations.

Focused checks include `tests/internalAuthUnit.test.ts`,
`tests/internalAuthBoundary.test.ts`, `tests/mongodbNativePersistence.test.ts`,
the architecture/storage guardrails, and environment-gated UAT for OAuth flows.
