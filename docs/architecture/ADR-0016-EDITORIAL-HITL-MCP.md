# ADR-0016: Editorial HITL MCP for X Draft Approval

## Status

Superseded by ADR-0017 for publication and remote transport, 2026-08-09.
Its server-owned model selection was superseded by ADR-0018, 2026-08-22.

## Context

The existing per-news X workflow rewrote and delivered an already approved
newsletter item in one application operation. It could not represent an X draft
that was prepared first and then reviewed by a human. Adding mutation tools to
the read-only Business Intelligence MCP would also weaken its closed query
boundary.

## Decision

1. Keep `daily_ev_business` read-only.
2. Add a separate local STDIO server, `daily_ev_editorial_hitl`.
3. Select only `new` Tesla articles from a bounded 1-72 hour window, capped at
   five records and deterministically ordered by publication time and score.
4. Historically, rewrite sequentially through `XPostRewriteAgent` and the
   central `llmGateway`; ADR-0018 moves this provider authority to the MCP client.
5. Persist each result idempotently in authoritative MongoDB `posted_news` with
   `workflowKind=editorial_hitl` and `status=pending_approval`.
6. A review tool accepts only `draftId`. The decision, reviewer, note, and exact
   confirmation phrase must arrive from MCP form elicitation.
7. Store approval/rejection as one conditional MongoDB update and append an
   approval-history event. Persist only the SHA-256 of the confirmation phrase.
8. Expose no publishing tool or publisher dependency. Approval is not delivery.
9. Retain Codex write-tool approval mode as an outer client control in addition
   to server-side form elicitation.

## Failure Modes

| Failure | Behavior |
| --- | --- |
| Kafka, X, or publisher unavailable | No effect; they are outside this workflow |
| Local model unavailable or output rejected | Candidate is counted failed; no draft is persisted |
| MongoDB unavailable after rewrite | No draft is persisted; a retry is safe |
| Duplicate invocation | Unique dedupe key returns the existing draft |
| Client lacks form elicitation | Review fails closed; no approval mutation occurs |
| Concurrent review | Conditional `pending_approval` update permits only one decision |
| Prompt injection in source/draft | Content is bounded and labelled untrusted; gateway and final post guards apply |
| Compromised MCP model output | Output cannot approve itself, publish, or access tools/credentials |

## Security Consequences

This server has a narrowly scoped MongoDB write capability for pending draft
creation and approval-state transitions. It has no X credential, publisher,
shell, browser, filesystem, source configuration, scheduler, broker, or
infrastructure capability. Reviewer labels establish a local operational audit,
not strong remote identity; a remote or multi-user deployment requires a new ADR
with authenticated identity binding and authorization.
