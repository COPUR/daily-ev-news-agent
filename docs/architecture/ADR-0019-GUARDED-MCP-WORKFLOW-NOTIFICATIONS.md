# ADR-0019: Guarded MCP Workflow Notifications

## Status

Accepted, 2026-08-22.

## Context

Business-news queries and editorial Sampling can outlive an MCP client's normal
interactive feedback interval. Returning only a final tool result makes healthy
model, storage, elicitation, and publishing waits appear stalled. MCP logging
and progress notifications solve this, but an unrestricted logging context can
also become a data-exfiltration path for scraped content, model output,
credentials, provider errors, human confirmations, and public post text.

## Decision

1. Both MCP servers advertise the standard logging capability. Tool handlers
   use `sendLoggingMessage()` and request-scoped `notifications/progress`; MCP
   concerns remain in adapters and do not enter domain ports.
2. Notification messages come from one version-controlled stage allowlist.
   Callers cannot supply arbitrary message strings.
3. Notification metadata permits bounded non-negative integer counters only.
   Evidence, queries, reports, URLs, IDs, errors, endpoints, sampled text,
   credentials, confirmation phrases, and provider payloads are forbidden.
4. Progress is an integer from 0 through 100, must increase strictly, and is
   emitted only when the original request carries an opaque progress token.
5. Each tool call may emit no more than 32 logging and 32 progress
   notifications. This bounds protocol, UI, and audit amplification.
6. Notification delivery is best effort. A logging or progress transport error
   cannot turn successful repository, approval, or publishing work into a
   failed business result.
7. Cancellation is checked before repository/model work and before a confirmed
   human decision or publication begins. Sampling requests inherit the abort
   signal. Once an irreversible publication call has begun, authoritative
   delivery reconciliation completes even if the UI disconnects.
8. CLI clients render status on stderr and reserve stdout for the final
   machine-readable result. The display boundary bounds lines and re-redacts
   credential, JWT, email, and control-character patterns.
9. Progress may reset a client's inactivity timeout, but clients retain an
   absolute workflow deadline. Progress is observability, never authorization,
   liveness proof, approval evidence, or permission to retry a side effect.

## Workload and Failure Boundaries

One editorial preparation call remains capped at five candidates, two Sampling
calls per candidate, 900 requested output tokens per Sampling call, and 25
normal stage checkpoints. Read-only business tools use four checkpoints. No
heartbeat fabric, autonomous retry loop, task queue, or extra model call is
introduced.

If a client does not request progress, the tool still runs and bounded logging
may be delivered. If logging is filtered or notification delivery fails, the
tool result remains authoritative. If a client cancels before an expensive or
irreversible boundary, the operation stops safely. Failures return the existing
sanitized tool error and a fixed warning stage; raw exceptions are never logged
to the client.

## Consequences

Users receive immediate, stage-specific feedback in CLI, desktop, and web MCP
hosts without widening model, storage, approval, or publishing authority. The
tradeoff is a small adapter and test surface plus the need to add new workflow
stages centrally rather than logging ad hoc strings from feature code.
