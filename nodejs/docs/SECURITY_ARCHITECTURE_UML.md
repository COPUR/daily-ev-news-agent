# Security Architecture

![Authentication and secret flow](diagrams/rendered/SecurityAuthFlow.svg)

OAuth 2.1 with PKCE/DPoP protects configured external access; short-lived internal
JWT sessions protect administrative routes in the local dashboard mode. Active
token lifecycle records live in `internal_auth_tokens`. Runtime secrets are
AES-encrypted envelopes in `runtime_secrets`; their master key is supplied from
the process/workload secret boundary and is never stored beside ciphertext.

## Trust boundaries

- Scraped content, broker payloads, dashboard input, and model output are
  untrusted and validated before application use.
- Secret list/read APIs return masked metadata only. Logs and policy audits must
  exclude plaintext credentials and raw provider requests.
- AI/model code has no shell, browser, filesystem, Kubernetes, secret, catalog,
  publishing, or administrative mutation capability.
- External publication requires server-side policy, deterministic dedupe, an
  attributable human approval, and durable outcome recording.
- MongoDB production access requires TLS, authentication, least-privilege
  application/backup roles, network isolation, rotation, and audited restore.
- Redis, brokers, search, and model endpoints use distinct identities and never
  become secret or business-data authorities.
