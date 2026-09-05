# Security: RBAC and Token Management

Last reviewed: 2026-09-05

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
| OAuth + DPoP | `OAUTH2_DPOP_ENABLED=true` plus public origin, issuer, audience, and JWKS | All non-bypassed API routes require a valid issuer token and matching DPoP proof; internal-admin checks still apply to their protected operations |

The default OAuth bypass is limited to the status-only `/health` endpoint.
Verbose health and Prometheus metrics remain behind DPoP and the
`system:operations` route scope; production startup rejects a bypass that names
either endpoint.
Implementation: [`../src/security/oauthDpop.ts`](../src/security/oauthDpop.ts),
[`../src/services/internalAuth.ts`](../src/services/internalAuth.ts), and
[`../src/routes/platformAdmin.ts`](../src/routes/platformAdmin.ts).

## DPoP validation

Protected requests require:

1. `Authorization: DPoP <access-token>` and a `DPoP` proof JWT;
2. issuer, audience, explicit asymmetric-algorithm, signature, and time claim
   validation through configured JWKS material, including mandatory access-token
   `sub`, `iat`, `exp`, and `azp`/`client_id` attribution;
3. access-token `cnf.jkt` matching the proof key thumbprint;
4. an exact proof `typ=dpop+jwt`, plus `ath`, `htu`, and `htm` matching the token,
   canonical configured public origin, request path, and method (request
   forwarding headers cannot set `htu`);
5. bounded proof `iat` and a unique `jti` within the in-memory replay TTL; the
   proof is registered only after `ath` and `cnf.jkt` binding succeeds;
6. all globally configured `OAUTH2_REQUIRED_SCOPES_CSV` scopes.

Remote JWKS endpoints must use HTTPS and remain on the issuer origin beneath the
issuer path. Explicit loopback HTTP is available only to non-production runtimes.

The process-local replay cache is partitioned by the validated subject/client
identity and then by both the token `cnf.jkt` and verified proof-key thumbprint.
Entry identities include that principal/key binding, `jti`, method, and canonical
`htu`. Each principal has an independent active-proof quota, so exhausting one
principal cannot consume an existing principal's proof allocation. Live entries
are never evicted. `OAUTH2_DPOP_REPLAY_MAX_PRINCIPALS` (default `4096`),
`OAUTH2_DPOP_REPLAY_MAX_KEYS_PER_PRINCIPAL` (default `8`), and
`OAUTH2_DPOP_REPLAY_MAX_PROOFS_PER_PRINCIPAL` (default `256`) bound memory and
fail closed. The former `OAUTH2_DPOP_REPLAY_CACHE_MAX_ENTRIES` remains only as a
compatibility alias for the per-principal proof quota. Baseline token scopes and
all mandatory identity claims are checked before replay state is allocated.

Production deployments with more than one API replica must use a shared,
atomic replay store with the same partitions, quotas, identity key, and TTL, or
enforce equivalent replay protection at a trusted gateway. An in-memory cache
protects only one process and is not sufficient for multi-replica replay
prevention.

## Passkey and internal token lifecycle

The bundled dashboard authenticates operators with WebAuthn passkeys. The API
generates short-lived, one-use challenges, binds each ceremony to an exact
allowlisted origin and RP ID, and requires user verification. Registration
uses `http://localhost` for local HTTP development; IP-address RP IDs are
rejected before a browser ceremony is issued. Production origins require HTTPS.
The service persists only public credential material, an opaque user handle, transports,
device/backup metadata, and the signature counter in
`internal_auth_passkeys`. Challenges are atomically consumed from the TTL-bound
`internal_auth_passkey_challenges` collection. Authenticator private keys and
biometric data remain on the authenticator. Authentication options include an
`allowCredentials` list built from the credentials registered for the active
RP ID, preventing an unrelated local passkey from reaching verification.

The bundled dashboard resolves one trusted API base from deployment-owned
`<meta name="daily-ev-api-base">` configuration, or from its own origin when
that value is empty. Browser query parameters and Web Storage cannot override
the base, every dashboard API request is relative to it, and there is no
cross-origin retry after a network error or 404. The configured base must use
HTTPS; only exact `localhost`, `127.0.0.1`, or `::1` loopback development may
use HTTP. This legacy dashboard is supported only for local/internal-auth mode.
It does not generate DPoP proofs, so the production manifests set
`SERVE_DASHBOARD_STATIC=false` and expose only the API ingress. The repository
does not yet ship a production deployment artifact with operational feature
parity for `ui/`, so the Kubernetes template marks dashboard rollout as
blocked. A release must supply and verify that separate DPoP SPA before
replacing the CORS/passkey origin placeholders; never publish the bundled
dashboard or weaken API authentication as a workaround.

A verified assertion issues the existing short-lived JWT and persists its
lifecycle in MongoDB `internal_auth_tokens`. Authorization checks validate
signature and claims before a single conditional MongoDB find-and-update matches
the `jti`, username, token hash, active/non-revoked state, and database expiry
and records `lastUsedAt`. A conditional-update miss always denies access; a
diagnostic read may select the stable error code but cannot authorize a stale
row. Logout updates the authority record. The password `/authenticate` route
remains a recovery/CLI compatibility path but is not exposed by the dashboard.

The application service depends only on token and authentication-attempt
repository ports in `src/services/internalAuth/ports.ts`. Transaction and
Mongoose details are confined to the infrastructure adapters.
Authentication atomically revokes previous sessions and creates the replacement
inside one majority-backed MongoDB transaction. A partial unique index on
`username` where `tokenActive=true` is the persistence backstop for the
single-active-session rule.

Password attempt locks and request-rate windows are shared MongoDB state, not
process-local maps. Each document is scoped to a keyed, opaque digest of the configured
account plus the canonical client source, updated atomically, and removed by a
TTL index after the longest active lock/rate window plus a bounded grace period.
Consequently, replicas make the same decision while failures from one source
cannot lock recovery for a different source. Raw usernames and client IPs are
not persisted in the attempt-state collection. Production proxy trust must
remain narrowly configured so untrusted callers cannot choose the source key.

The operator session has an absolute three-hour lifetime
(`INTERNAL_AUTH_TOKEN_TTL_SECONDS=10800`). It is not sliding: browser activity
does not extend expiry. Only one active token is retained per operator, lock or
logout revokes it, and an API restart invalidates local-development sessions
when the process-only signing key rotates. This TTL is separate from X OAuth2
access-token lifetime.

The legacy dashboard keeps the passkey-issued internal bearer only in JavaScript
memory and deletes the older `dailyEvInternalAuthSession` session-storage entry
at startup. It does not persist the token, its API binding, or another trusted
API origin in Local Storage or Session Storage. Reloading the dashboard
therefore requires a new passkey assertion.

When OAuth DPoP is enabled, the two authorization layers use separate headers:
`Authorization: DPoP <oauth-access-token>` and the matching `DPoP` proof protect
the API boundary, while `X-Internal-Authorization: Bearer <internal-session>`
protects operator-only actions. The server never interprets the OAuth header as
an internal session. The decoupled SPA client accepts an internal session token
only as an in-memory per-request option and emits this dedicated header. In
legacy no-OAuth development mode only, `Authorization: Bearer` remains accepted
for compatibility. Both authorization headers are redacted from structured
application logs and must be allowed explicitly by the deployment CORS policy.
Ingress, load-balancer, and API-gateway access logs must also omit or redact
both header values.

First-passkey enrollment is default-off. It requires an explicit bootstrap
flag, an empty credential collection, an exact allowed loopback/private browser
origin, and a single bootstrap credential enforced by a unique database index.
Every later enrollment requires an active internal session. The registration
challenge is bound to the initiating token subject and JTI, and the verify
request re-authorizes that same bearer against the server-side token record.
Logout, lock, expiry, or revocation between options and verification therefore
ends the ceremony; another session cannot complete it. First-passkey bootstrap
remains a separate, credential-empty and private-network-only flow. Secrets are
separate encrypted envelopes in `runtime_secrets` and list APIs return masked
metadata only.

The application never persists plaintext passwords, provider credentials, raw
tokens, or the runtime-secret master key. Keep the master key in an external
workload secret boundary and rotate it through a controlled re-encryption plan.

For macOS development only, the local process launcher uses the login Keychain
item `daily-ev-news-agent.runtime-secrets-master-key` as that external boundary.
An absent item is generated once with OS cryptographic randomness and written
through a short-lived Security.framework helper. The key crosses only process
memory/stdin, the helper binary contains no key material and is immediately
removed, and the value never enters argv, `.env`, application logs, or the
repository. This adapter is disabled in production and on non-macOS hosts;
those environments remain responsible for deployment-time secret injection.

The local launchers generate `INTERNAL_AUTH_JWT_SECRET` only in process memory
when it is absent and the runtime is not production. This development fallback
is not logged or written to local configuration, rotates on process restart,
and therefore invalidates previously issued browser sessions. Production
remains fail-closed and requires an externally supplied signing key.

## RBAC policy

Recommended roles are `platform_admin`, `ops_operator`, `news_editor`, and
`analyst_readonly`. `OAUTH2_REQUIRED_SCOPES_CSV` remains a global, additive
requirement for every non-bypassed route; the production example uses
`news:read`. The route middleware then applies this explicit scope matrix:

| Route group | Required route scope and configuration | Typical roles |
| --- | --- | --- |
| Ordinary safe article, post, newsletter, source, CPO result, and EPDK reads | No additional route scope; global scopes still apply | analyst, editor, operator, administrator |
| Article, newsletter, deduplication, and local editorial/model mutations | `news:write` (`OAUTH2_NEWS_WRITE_SCOPE`) plus any server-side approval policy | editor, administrator |
| `/sources*` and `/scraper-improvements*` mutations, plus source-connector `/x/preview` and `/x/api-request` operations | `sources:manage` (`OAUTH2_SOURCES_MANAGE_SCOPE`) | operator, administrator |
| `/cpo-pricing-engine*` mutations and source-config reads, excluding its pipeline sub-routes | `cpo:manage` (`OAUTH2_CPO_MANAGE_SCOPE`) | operator, administrator |
| All `/pipeline*`, `/cpo-pricing-engine/pipeline*`, CPO scaling, and raw system-log operations | `pipeline:operate` (`OAUTH2_PIPELINE_OPERATE_SCOPE`) | operator, administrator |
| All `/catalog*` reads and mutations | `catalog:manage` (`OAUTH2_CATALOG_MANAGE_SCOPE`) plus internal actor attribution | administrator |
| All `/scheduler/jobs*` reads and mutations | `scheduler:manage` (`OAUTH2_SCHEDULER_MANAGE_SCOPE`) plus internal authorization | operator, administrator |
| `/health/verbose` and `/metrics` | `system:operations` (`OAUTH2_SYSTEM_OPERATIONS_SCOPE`); external probes additionally require explicit `probe=true` | operator, administrator |
| All `/system/config*` operations and `/auth/policy` | `system:config` (`OAUTH2_SYSTEM_CONFIG_SCOPE`) plus internal authorization | administrator |
| All `/system/secrets*` and protected `/oauth/x*` operations | `system:secrets` (`OAUTH2_SYSTEM_SECRETS_SCOPE`) plus internal authorization | administrator |

Category-specific mutation scopes replace the generic `news:write` route scope;
they do not stack with it. Global scopes remain additive, and existing internal
administrator, approval, and actor-attribution checks remain mandatory. The
password `/authenticate` and token `/logout` session-lifecycle operations are
not editorial writes and therefore do not require `news:write`. Catalog routes
require an attributable internal actor by default; the header-only override is
local-only.

## SPA token lifecycle

The SPA preserves only the one-time OAuth state and PKCE verifier in
browser-session storage while the authorization redirect is in flight. After
the callback it generates a non-exportable DPoP private key, exchanges the
code, keeps the DPoP key and all access/refresh/ID tokens in memory, refreshes
before expiry, generates a proof per request, handles DPoP nonce retry, and
clears memory on logout. A page reload intentionally requires a new login. The
SPA must not write tokens or private key material to browser storage, logs,
URLs, or analytics. See `ui/src/auth/` for the browser adapter.

## Keycloak DPoP contract gate

The local realm export keeps `daily-ev-spa` public and authorization-code-only,
requires PKCE S256 and DPoP-bound access tokens, disables direct grants,
implicit flow, service accounts, and full-scope role inheritance, and attaches
only the `news:read` application scope plus Keycloak's non-consent `basic`
scope, which emits the `sub` identity claim required by the resource server.
This explicit scope is required by the
[Keycloak 26.7 subject-claim model](https://www.keycloak.org/docs/26.7.0/upgrading/#sub-claim-is-added-to-access-token-via-protocol-mapper).
`daily-ev-api` is a bearer-only audience client and cannot obtain tokens itself.
No permanent test user or password is stored in the realm export.

`npm run test:keycloak-dpop-contract` verifies that static policy. The separate
`npm run test:integration:keycloak-dpop` gate starts the digest-pinned local
Keycloak/PostgreSQL stack under an isolated Compose project, generates all
bootstrap credentials in process, and creates a temporary direct-grant client
and unprivileged user through the admin API. The gate proves that Keycloak
returns `token_type=DPoP`, that the access-token `cnf.jkt` equals the generated
public-key thumbprint, and that the real token/proof is accepted by the project
OAuth middleware on `GET /articles/page`; it also verifies one-use proof replay
rejection. Test identities, credentials, containers, and volumes are deleted
on exit. Direct grants remain forbidden on the permanent SPA client.

## Operational controls

- Production startup rejects an empty or invalid `APP_TRUST_PROXY_CIDRS_CSV`;
  configure only bounded private, link-local, or exact loopback
  ingress-controller source CIDR(s). Public, unspecified, IPv4-mapped IPv6,
  IPv4 prefixes broader than `/16`, IPv6 prefixes broader than `/64`, and broad
  loopback ranges are rejected. Never use `0.0.0.0/0`, `::/0`, or a named broad
  trust preset. Express then derives
  `request.ip` from `X-Forwarded-For` only for an immediate trusted peer;
  application code never reads that header directly.
- `/health` discloses only `{"status":"ok"}`. Credentialed provider probes in
  `/health/verbose` are opt-in, single-flight/cached, response-size bounded,
  DNS-pinned, and return only fixed error codes and aggregate details—not
  provider URLs, account IDs, raw log payloads, or credentials.
- Production keeps `RUNTIME_CONFIG_WRITABLE=false`, leaves
  `RUNTIME_CONFIG_FILE` on the read-only image, and applies changes through a
  rollout. A controlled local overlay may instead opt into a narrowly scoped
  writable volume; the local default remains `$PWD/.env`. This file is for
  non-secret runtime overrides only.
- Production startup also requires exact, non-loopback HTTPS entries in
  `INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS_CSV`, a safe explicit
  `INTERNAL_AUTH_USERNAME`, and an independently generated
  `INTERNAL_AUTH_JWT_SECRET` of at least 32 bytes. Supply a valid generated
  `scrypt$<salt_b64>$<hash_b64>` recovery hash, or explicitly enable the
  private-network-only first-passkey bootstrap. The deployment manifests use
  deliberately invalid `REPLACE_WITH_*` values so an uncustomized example
  cannot start.
- Keep access-token and internal-token TTLs short; revoke sessions during
  incident response.
- Before deploying the single-active-session unique index, run
  `npm run mongo:indexes` from the release image. Its idempotent pre-index
  reconciliation keeps the newest token by `issuedAt` (then `_id`) and marks
  older active duplicates `legacy_duplicate_reconciliation`. A migration/index
  failure blocks release admission; never delete token rows by hand to bypass it.
- Treat the three-hour operator TTL as the local product requirement and reduce
  it for higher-risk deployments; never implement sliding renewal in the UI.
- Rotate IdP signing keys and secret-encryption keys under audited procedures.
- Keep bypass paths minimal and alert on DPoP rejection/replay patterns.
- The built-in passkey ceremony limiter is a bounded, process-local defense for
  local/single-replica use. Multi-replica production deployments must also
  enforce a shared or ingress-level limiter keyed from the trusted client IP;
  active local blocks are never evicted merely to admit a new high-cardinality
  key.
- Use TLS end-to-end and separate identities for MongoDB, broker, cache, search,
  model, backup, and deployment access.
- Treat publication, secrets, catalog administration, migrations, and
  infrastructure mutation as explicit human-authorized operations.

Focused checks include `tests/passkeyAuthService.test.ts`,
`tests/passkeyAuthRouter.test.ts`, `tests/dashboardPasskeyAuthUi.test.ts`,
`tests/dashboardApiOriginPolicy.test.ts`, `tests/runtimeSecurity.test.ts`,
`tests/clientIp.test.ts`,
`tests/localRuntimeKeychain.test.ts`,
`tests/internalAuthUnit.test.ts`,
`tests/internalAuthBoundary.test.ts`, `tests/internalAuthTokenRepository.test.ts`,
`tests/internalAuthTokenReconciliation.test.ts`,
`tests/mongodbNativePersistence.test.ts`,
`tests/oauthDpopMiddleware.test.ts`,
`tests/oauthScopeAuthorization.test.ts`, `tests/oidcSecurityPolicy.test.ts`,
the architecture/storage guardrails, and environment-gated UAT for OAuth flows.
