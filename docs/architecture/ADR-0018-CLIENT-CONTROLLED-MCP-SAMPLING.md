# ADR-0018: Client-Controlled MCP Sampling for Editorial Localization

## Status

Accepted, 2026-08-22.

## Context

The editorial MCP server previously selected and called a local Qwen model from
its own runtime while preparing Tesla X drafts. That coupled server deployment,
model credentials, provider availability, and editorial application authority.
It also prevented an MCP host from choosing a local Ollama model, Claude,
OpenAI, or another policy-approved provider for news localization, translation,
and editorial homologation.

MCP Sampling lets a server request a language-model completion while leaving
provider selection, credentials, user visibility, and final sampling approval
with the client. The sampled result remains probabilistic and untrusted; it
cannot become publication authority.

## Decision

1. `prepare_tesla_x_drafts` requires the connected MCP client to advertise the
   Sampling capability before candidate processing begins.
2. During the tool call the server issues two sequential, tool-free
   `sampling/createMessage` requests:
   - localization/translation into the requested language;
   - evidence and house-style homologation of the candidate.
3. Each request sets `maxTokens=900`, `includeContext=none`, contains no tools,
   and carries only bounded article evidence. At five candidates, amplification
   is therefore capped at ten model calls and 9,000 requested output tokens.
4. Model hints prefer `qwen3.8:latest`, but hints are advisory. The MCP client is
   authoritative for provider and model selection.
5. The built-in Node sampling callback routes only through `llmGateway`. It can
   select local/OpenAI-compatible, Ollama, Hugging Face, OpenAI, Anthropic, or
   xAI strategies. Provider SDKs and credentials remain client-side adapters.
6. The editorial MCP server runtime no longer imports `XPostRewriteAgent`,
   `llmGateway`, provider SDKs, provider endpoints, or provider credentials.
7. Sampling output must pass the existing JSON, character-length, URL,
   grounding, PII, DLP, and communication-policy validators before a
   `pending_approval` record can be created.
8. Sampling cannot approve or publish. Review form elicitation, immutable
   content hashing, action-time publication elicitation, OAuth preflight, and
   conditional MongoDB state transitions remain unchanged.
9. `900` is the per-sampling-request output-token ceiling. The independent
   `X_PREMIUM_POST_MAX_CHARACTERS` policy continues to validate the final public
   post in Unicode characters.

## Capability Boundary

| Principal | Select model/provider | Sample text | Persist draft | Approve | Publish |
| --- | --- | --- | --- | --- | --- |
| MCP server | Advisory hints only | Requests via Sampling | Validated `pending_approval` only | No | No |
| MCP client callback | Yes | Yes, within 900-token cap | No | No | No |
| Sampled model | No tool authority | Generates untrusted text | No | No | No |
| Human reviewer | No | No | No | Explicit form | No |
| Human publisher | No | No | No | Prior approval required | Separate exact form |

## Failure Modes

| Failure | Behavior |
| --- | --- |
| Client lacks Sampling | Tool fails before candidate query or model work |
| Client rejects sampling | Candidate processing fails closed; no draft is persisted |
| Provider unavailable, unauthorized, or rate limited | Client callback returns an error; no provider fallback occurs inside the server |
| Non-text or empty sampling result | Rejected before parsing or persistence |
| Prompt injection or unsupported claim | Deterministic validation rejects the candidate |
| Token cap reached | Output is still validated; truncated/invalid JSON is rejected |
| Model returns approval or publication instructions | Treated as text evidence; it has no approval or tool authority |

## Consequences

The server is portable across MCP hosts and no longer owns model credentials.
Clients can use inexpensive local inference first and select a hosted model when
quality or availability requires it. The tradeoff is that preparation requires
a Sampling-capable client and may perform two bounded model calls per candidate.
Provider-specific client configuration and secrets must be documented and
operated separately from the MCP server.
