# ADR-0020: MCP Roots and Stateful Streamable HTTP

## Status

Accepted, 2026-08-22.

## Context

MCP Roots let a client declare the local files or directories a server may
operate on. The SDK negotiates the capability and transports `roots/list`, but
does not turn a Root into authorization or safely open files. A server that
uses client Roots without its own policy can accept an over-broad root, confuse
path prefixes, or retain stale permissions after a Roots change.

The editorial HTTP adapter also used stateless Streamable HTTP. That mode is
incompatible with this server's client-controlled Sampling, form elicitation,
live logging, progress, and future Roots requests because those features need a
client session and server-to-client communication.

## Decision

1. Roots are an additional deny-by-default restriction, never a replacement
   for OAuth, tool scopes, human approval, or server policy.
2. The reusable `isGeneratedNewsAllowed()` guard accepts only local `file://`
   URIs, matching the current MCP Root contract. It rejects remote authorities,
   credentials, ports, query strings, fragments, encoded separators/NULs,
   prefix-confusion paths, oversized lists, timeouts, and clients without the
   Roots capability.
3. Access requires intersection: the requested path must be contained by a
   server-configured allowlisted root and by a root returned from the client's
   current `roots/list` response. No server allowlist means no access.
4. Roots are requested on each authorization decision. The server does not
   cache a permission across `notifications/roots/list_changed`.
5. URI containment is not a file-open primitive. A future filesystem adapter
   must additionally defend its open operation against symlink and time-of-check
   to time-of-use attacks and keep audit records. No filesystem-backed news tool
   is introduced by this decision.
6. Existing business and editorial tools remain MongoDB-backed and therefore
   do not pretend that MongoDB documents are files. They do not request Roots or
   gain filesystem authority.
7. The editorial Streamable HTTP adapter is stateful. Initialization creates a
   cryptographically random session ID; all later requests require that ID.
   Unknown IDs fail with 404 and absent/invalid IDs fail with 400.
8. Each session is bound to the validated OAuth client ID, subject,
   initialization-token expiry, and initialization scope ceiling. A valid token
   for a different identity cannot attach, a later token cannot elevate the
   ceiling or extend the session lifetime, and expiry requires initialization of
   a new session. The process holds at most 100 active sessions and closes them
   during shutdown.
9. SSE response mode remains enabled (`enableJsonResponse: false`). Stateless
   and JSON-only configurations are rejected by repository guardrails because
   they reduce the negotiated feature set this workflow requires.
10. Short requests have per-session and per-principal in-flight limits and a
    per-principal post-initialization rate limit. The one long-lived standalone
    GET/SSE stream is accounted separately. Sampling and elicitation carry the
    originating request ID so privileged requests remain on their POST response
    stream instead of crossing a narrower standalone channel.
11. JSON-RPC response IDs are not authorization. Each outbound Sampling or
    elicitation request is bound to the originating tool request's principal,
    scopes, and token expiry. Incoming results, errors, cancellation, and
    progress are checked against the correct directional ID space before
    transport dispatch. A token narrowed below that requirement cannot act as a
    confused deputy.
12. JSON-RPC batch POSTs are unsupported and rejected before session admission.
    Per-principal rate and concurrency limits therefore account for exactly one
    message, rather than one HTTP envelope containing unbounded parallel work.

## Protocol Lifecycle

```text
POST initialize (OAuth bearer)
  -> initialize result + mcp-session-id
  -> initialized notification
  -> optional GET /mcp SSE channel using the same session ID
  -> POST tool/resource/prompt requests using the same session ID
  -> server-to-client Sampling, elicitation, logging, and progress
  -> DELETE /mcp using the same session ID
```

Request/result messages remain paired. Notifications remain one-way. The SDK
chooses the applicable Streamable HTTP response/SSE stream for each message;
application code does not hard-code a presumed connection for a notification
type.

## Consequences

The remote editorial adapter can now support its advertised Sampling,
elicitation, logging, and progress behavior over Streamable HTTP. Clients must
initialize and retain session IDs, load balancers must preserve or externally
coordinate session ownership, and abandoned sessions consume bounded memory
until closed or process restart. Stateless horizontal scaling requires an
explicit future design for shared session/event state rather than silently
disabling protocol capabilities.

Roots support is ready for a narrowly specified future file adapter without
widening today's MongoDB authority. Clients may advertise Roots now, but an
empty list is valid and causes any future guarded file access to fail closed.
