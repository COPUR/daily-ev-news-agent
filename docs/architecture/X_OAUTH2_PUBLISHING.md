# Managed X OAuth2 Publishing

Last reviewed: 2026-08-10

## Boundary

The X OAuth2 application service owns PKCE lifecycle, account/scope/expiry
policy, and delivery classification. It depends only on ports. The official
`@xdevplatform/xdk` package is confined to the infrastructure adapter.

```mermaid
flowchart LR
  UI["Dashboard operator"] -->|"admin-authenticated connect"| Route["X OAuth routes"]
  Route --> App["XOAuthService"]
  App --> Repo["XOAuthRepositoryPort"]
  App --> Provider["XOAuthProviderPort"]
  Repo --> Mongo["MongoDB transaction"]
  Mongo --> Attempts["x_oauth_attempts: hashed state + encrypted verifier + TTL"]
  Mongo --> Metadata["x_oauth_connections: account, scope, expiry"]
  Mongo --> Secrets["runtime_secrets: encrypted token bundle"]
  Provider --> XDK["XDK infrastructure adapter"]
  XDK --> X["X OAuth2 and API v2"]
  HITL["Approved Turkish news + posted_news reservation"] --> Publisher["XPublisherPort"]
  Publisher --> App
```

## Connection Sequence

1. An authenticated administrator saves Client ID and Client Secret through
   the encrypted runtime-secret API. Neither credential is written to runtime
   config or a local file.
2. `POST /oauth/x/connect` creates cryptographically random state and PKCE
   verifier values. Only the state hash is stored; the verifier is encrypted.
3. X redirects to the exact loopback callback.
4. The callback atomically consumes the attempt before exchanging the code.
5. The service requires `tweet.read`, `users.read`, `tweet.write`, and
   `offline.access`, then calls `/2/users/me`.
6. The connection is rejected unless username matches `EXPECTED_X_USERNAME`
   (default `ev_news_editorial`) case-insensitively.
7. Access and refresh tokens are encrypted together as one runtime-secret
   bundle; metadata is updated in the same MongoDB transaction.

## Refresh Lifecycle

1. `offline.access` is mandatory, so the callback must return a refreshable
   user-context grant.
2. Publish preflight refreshes access when it is within 90 seconds of expiry.
   An authenticated operator may force the same lifecycle through
   `POST /oauth/x/refresh`.
3. X may rotate the refresh token or omit it when unchanged. A rotated value
   replaces the encrypted token; an omitted value preserves the existing
   encrypted token. An omitted scope list preserves the previously validated
   required scopes.
4. Every refresh calls `/2/users/me` and rejects account-ID or username drift
   before the new bundle and metadata are saved transactionally.
5. Only sanitized account, scope, expiry, and refresh-state metadata reaches
   the UI or audit log. Provider error bodies and token values are discarded.
6. The dashboard operator JWT has a separate, absolute three-hour lifetime. It
   neither changes X token expiry nor creates a sliding X session.

## Publish Sequence

1. An authenticated operator requests preparation. OAuth preflight validates
   the managed account, scopes, and expiry before any model work.
2. The guarded agent generates the exact Turkish X text. The service validates
   DLP, length, and source URL, then reserves the deterministic `posted_news`
   identity as `pending_approval`; X is not called.
3. The dashboard displays the exact stored text and its content fingerprint.
   The operator's separate publish decision is bound to `postedNewsId` and
   `contentHash`.
4. OAuth preflight loads the encrypted token bundle, checks scopes and expiry,
   refreshes when within 90 seconds of expiry, and revalidates `/2/users/me`.
5. The service records attributable approval, atomically changes the prepared
   row to `posting`, and sends its exact stored text without another model call.
6. The XDK adapter issues one create request with SDK retries disabled.
7. A deterministic 4xx is `failed`. A network/5xx create outcome is
   `uncertain`, which blocks blind retries. Post-create verification failure is
   also `uncertain`.
8. Only a verified X post ID finalizes `posted_news` as posted.

## Secret Rules

- No OAuth access token, refresh token, Client Secret, PKCE verifier, or master
  key is returned to the browser, emitted to logs, or written to local files.
  Client ID is accepted once by the browser but is encrypted at rest with the
  same runtime-secret envelope.
- `RUNTIME_SECRETS_MASTER_KEY` is deployment-injected. The macOS development
  launcher may inject it from the login Keychain; this local adapter is
  disabled in production and never writes the value to `.env` or argv.
- Callback query values are fully redacted and OAuth responses are `no-store`.
- AI rewrite components never receive credential, connection, or token access.
