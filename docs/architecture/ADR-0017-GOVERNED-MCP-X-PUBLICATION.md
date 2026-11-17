# ADR-0017: Governed MCP X Publication and Remote Transport

## Status

Accepted, 2026-08-09.

## Context

ADR-0016 deliberately stopped at editorial approval. Operators also need to
complete the per-news workflow from MCP clients. Local Codex uses trusted STDIO,
while Grok custom connectors require public Streamable HTTP. A model request or
an editorial approval is not sufficient evidence for a public X side effect.

## Decision

1. Keep the read-only Business Intelligence MCP unchanged.
2. Extend only `daily_ev_editorial_hitl` with `publish_tesla_x_draft`.
3. Accept only `draftId` as the tool argument. Obtain publication actor and the
   immutable confirmation phrase from a second MCP form elicitation.
4. Bind confirmation to draft ID, full content SHA-256, and the configured managed X account (`EXPECTED_X_USERNAME`, default `@ev_news_editorial`).
5. Repeat X OAuth account, scope, and token-expiry preflight before mutation.
6. Transition `approved|failed -> posting` with one conditional MongoDB update.
   Concurrent callers cannot both obtain publication authority.
7. Send exact stored text with no model call after human approval. Persist
   `posted`, deterministic `failed`, or ambiguous `uncertain` delivery state.
8. Block automatic retries from `posting` and `uncertain`.
9. Keep `@xdevplatform/xdk`, encrypted token access, and provider calls in
   infrastructure adapters. Domain/application code sees `preflight` and `post`
   ports only.
10. Keep STDIO as the default local transport. Offer Streamable HTTP only as an
    explicitly started process with OAuth issuer, audience, expiry, subject,
    and action-scope validation.
11. Bind remote audit actor to OAuth `sub`; never trust a model or form label as
    remote identity.
12. Require HTTPS for non-loopback public MCP resources and publish Protected
    Resource Metadata for OAuth discovery.

## Capability Matrix

| Principal | Read | Prepare | Review | Publish | Authority source |
| --- | --- | --- | --- | --- | --- |
| Local Codex STDIO | Yes | Yes | Form required | Second form required | Local process trust + human elicitation |
| Grok web custom connector | OAuth scope | OAuth scope | OAuth scope + form | OAuth scope + second form | Audience-bound OAuth `sub` |
| Qwen rewrite agent | No tool access | Text proposal only | No | No | None |
| Tesla in-vehicle Grok | Not supported by current documented connector surface | No | No | No | N/A |

## Failure Modes

| Failure | Result |
| --- | --- |
| Missing form elicitation | No approval or publication mutation |
| Wrong account/scope/expiry | Fail before `posting` transition |
| Concurrent publish requests | One conditional transition wins |
| Provider rejects before ambiguous dispatch | `failed`; a new human publish confirmation may retry |
| Timeout or unverifiable create | `uncertain`; automatic retry blocked |
| Invalid issuer/audience/signature | HTTP request rejected before MCP dispatch |
| Public HTTP URL without HTTPS | Server startup rejected |
| Model prompt injection | Text remains untrusted evidence and cannot satisfy human form elicitation |

## Consequences

The same application contract supports Codex and an OAuth-capable remote MCP
client without granting model authority. A public deployment still requires a
real DNS name, TLS termination, authorization-server client registration,
audience mapping, network policy, rate limits, and operational monitoring.
Tesla vehicle UI support cannot be claimed until Tesla/xAI expose custom MCP
connectors there.
