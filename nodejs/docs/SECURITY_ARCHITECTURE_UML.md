# Security Architecture

![Authentication and secret flow](diagrams/rendered/SecurityAuthFlow.svg)

OAuth 2.1 with PKCE/DPoP protects configured external access. The bundled
dashboard uses WebAuthn passkeys to obtain short-lived internal JWT sessions for
administrative routes. Public credential metadata lives in
`internal_auth_passkeys`; one-use ceremonies live temporarily in
`internal_auth_passkey_challenges`; active token lifecycle records live in
`internal_auth_tokens`; shared, source-scoped lock/rate state lives temporarily
in `internal_auth_attempt_states`. Runtime secrets are AES-encrypted envelopes in
`runtime_secrets`; their master key is supplied from the process/workload secret
boundary and is never stored beside ciphertext.

## Trust boundaries

- Scraped content, broker payloads, dashboard input, and model output are
  untrusted and validated before application use.
- Secret list/read APIs return masked metadata only. Logs and policy audits must
  exclude plaintext credentials and raw provider requests.
- Passkey ceremonies require an exact allowlisted origin/RP ID, user
  verification, one-use challenges, and monotonic signature-counter handling.
  Authenticator private keys and biometric data never enter application storage.
- AI/model code has no shell, browser, filesystem, Kubernetes, secret, catalog,
  publishing, or administrative mutation capability.
- Local pipeline MCP mutation is a separate trust boundary: every tool call
  validates a short-lived active internal JWT record, and trigger/retry also
  require fresh digest-bound MCP form elicitation. The MCP owns no pipeline,
  broker, scheduler, source-mutation, infrastructure, secret, model, or
  publishing capability; it can only commit a governed command/audit/outbox
  transaction through the application port.
- External publication requires server-side policy, deterministic dedupe, an
  attributable human approval, and durable outcome recording.
- Dashboard one-click X publication is a single operator gesture but not a
  collapsed trust boundary: the server performs live `EXPECTED_X_USERNAME`
  (default `@ev_news_editorial`) account/scope/token preflight, records approval evidence, reserves one
  `posted_news` identity, and verifies delivery as separate ordered steps.
  `posting` and `uncertain` outcomes disable blind retries.
- The HITL desk exposes passkey unlock in context; a missing operator session
  leaves every X publication control disabled rather than bypassing preflight.
- The combined approval/publication endpoint independently authorizes the
  internal operator session, including when global OAuth/DPoP is disabled for a
  trusted local deployment; the UI lock is not the security boundary.
- MongoDB production access requires TLS, authentication, least-privilege
  application/backup roles, network isolation, rotation, and audited restore.
- Redis, brokers, search, and model endpoints use distinct identities and never
  become secret or business-data authorities.
