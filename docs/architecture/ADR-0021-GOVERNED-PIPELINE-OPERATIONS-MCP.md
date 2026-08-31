# ADR-0021: Governed Pipeline Operations MCP

## Status

Accepted, 2026-08-22.

## Context

The read-only Business Intelligence MCP can inspect bounded pipeline evidence
but cannot initiate work. Operators need a local protocol surface to preview a
manual ingestion run, request it, observe it, and retry only the immutable
failed-source set from an earlier run. Calling `runPipeline()` from an MCP tool
would couple protocol lifetime to execution, lose accepted work when the broker
is unavailable, and let duplicate requests create concurrent authority changes.

Pipeline input and output include scraped, model-derived, and operator-provided
text. All are untrusted. No model is needed to decide whether a run is allowed,
and model output must never become an execution principal or human approval.

## Decision

### Boundary and contract

Create a separate local STDIO server named `daily_ev_pipeline_ops`. The existing
`daily_ev_business` server remains read-only. The operations server exposes
exactly four tools:

| Tool | Mutation | Confirmation | Bound |
| --- | --- | --- | --- |
| `preview_pipeline_run` | No | No | Backend-owned enabled source IDs, maximum 20 |
| `trigger_ingestion_pipeline` | Accepts a command | Fresh MCP form elicitation | One ingestion-only run, no publishing |
| `get_pipeline_run_status` | No | No | One minimized command/run projection |
| `retry_failed_sources` | Accepts a command | Fresh MCP form elicitation | Immutable failed-source set from one prior run |

Tool arguments never accept URLs, selectors, source configuration, prompts,
credentials, shell text, pod names, broker addresses, or publication options.
The server has no provider/model, publishing, filesystem, browser, shell,
Kubernetes, source-mutation, direct scheduler, or direct broker port.

### Identity and human authority

STDIO trust is insufficient for mutation. The MCP runtime receives an inherited,
short-lived internal bearer token, validates its signature, issuer, audience,
expiry, active database record, and hash on every tool call, and maps that
validated operator to the server-owned `pipeline:execute` capability. The token
is never a tool argument or tracked configuration value.

Trigger and retry each require a fresh MCP form response after a server-side
preview. Confirmation is bound to operation, normalized request digest, and
idempotency key. Chat text, model output, scraped content, a previous approval,
or merely possessing the bearer token cannot satisfy this action-time check.

### Correctness and transaction boundary

MongoDB remains authoritative. One local majority-write transaction commits:

1. an immutable command receipt with actor, client, operation, request hash,
   bounded source IDs, predetermined run ID, correlation ID, and timestamps;
2. an append-only audit decision; and
3. a canonical `pipeline.operation.requested.v1` outbox event.

The idempotency identity is `(actor, operation, idempotencyKey)`. Reuse with the
same normalized request hash returns the existing receipt. Reuse with a
different hash is rejected. A partial unique active-slot index permits only one
active manual operations command across replicas. Cooldown and per-actor rate
limits are checked against authoritative receipts before acceptance.

The command transaction does not include pipeline execution. An outbox/broker
failure therefore cannot roll back an accepted command. The event dispatcher
retries delivery. A separate application dispatcher claims a receipt only after
its outbox row is `dispatched`, then invokes the existing pipeline orchestration
port with the predetermined run ID, `respectPolling=false`,
`skipPublishing=true`, and the validated source allowlist. It never addresses a
worker pod. Duplicate delivery and crash recovery reconcile against the stable
command and run IDs.

### Retry and status semantics

Failed-source retry derives source IDs exclusively from the referenced run's
persisted source outcomes. Client-supplied replacement IDs are forbidden. A
source is retryable only when its immutable run outcome records an error or a
failed attempt; disabled or deleted sources fail validation rather than being
silently replaced.

Status is explicit: `accepted`, `dispatching`, `running`, `completed`,
`partial`, or `failed`. It includes bounded counters and safe stage/correlation
metadata, not raw logs, errors, scraped text, URLs, prompts, configuration, or
credentials. Broker delay, dead-letter exhaustion, stale dispatch claims,
missing runs, and partial source completion remain distinct states or codes.

## Workload and Amplification

One human-confirmed tool call creates at most one command, one audit decision,
one outbox event, and one ingestion-only pipeline run over at most 20 enabled
sources. There are no model calls, agent loops, autonomous retries, publication
steps, or source edits. Repository and protocol retries converge on the same
idempotency key and run ID.

## Data and Index Plan

The command collection is queried by:

- actor/operation/idempotency key for idempotent acceptance — unique composite
  index;
- the singleton active slot — unique partial index;
- status/next-dispatch time for worker claims — ordered compound index;
- run ID and creation time for status/reconciliation — indexed lookups;
- actor/accepted time for cooldown/rate limiting — compound index.

The audit collection is append-only and indexed by command/time and actor/time.
No Redis cache is introduced. MongoDB sharding remains deferred; the bounded
command rate and singleton manual slot do not justify distribution.

## Threat Model

| Threat | Control | Failure behavior |
| --- | --- | --- |
| Prompt injection requests execution | Tool schema excludes prompts/URLs/config; deterministic policy only | Reject before persistence |
| Stolen or expired operator token | Per-call cryptographic and active-record validation; short expiry | Authentication error, no command |
| Approval replay | Fresh elicitation bound to operation/request hash/idempotency key | Confirmation mismatch, no command |
| Duplicate or concurrent request | Unique idempotency and active-slot indexes | Existing receipt or stable conflict |
| Idempotency key changed payload | Persisted request hash comparison | `pipeline_idempotency_conflict` |
| Broker outage | Receipt, audit, and outbox commit atomically before delivery | Remains `accepted`; delivery retries |
| Crash after run creation | Predetermined run ID and receipt/run reconciliation | No second run; state converges |
| Forged failed-source retry | Server derives source set from prior run evidence | Reject empty/invalid source set |
| Notification data exfiltration | Fixed stage allowlist and numeric counters | Notifications fail best effort |
| MCP gains infrastructure authority | Static import/tool allowlist fitness checks | Build/CI failure |
| Run attempts publication | Dispatcher hard-codes `skipPublishing=true` | No newsletter/X generation |

## Failure Matrix

| Failure | Authoritative result | Recovery |
| --- | --- | --- |
| Mongo transaction abort | No receipt, audit, or event | Safe client retry with same key |
| Duplicate key race | One receipt commits | Return it if hash matches |
| Broker unavailable | Receipt stays accepted; outbox retries | Automatic outbox retry |
| Outbox becomes dead | Command becomes failed with safe delivery code | Operator investigation; no hidden rerun |
| Dispatcher crashes before run insert | Stale claim is requeued | Same receipt/run ID retried |
| Dispatcher crashes after run insert | Run existence wins reconciliation | Receipt moves to running/final state |
| Pipeline partial completion | Run and receipt become partial | Retry tool uses only failed source set |
| Source disabled after preview | Acceptance/dispatch validation fails closed | New preview and human decision |
| MCP disconnect after acceptance | Command remains durable | Query status by command ID |

## Alternatives Rejected

- **Call the pipeline directly from the MCP tool:** couples command durability to
  the client connection and bypasses outbox ownership.
- **Use Redis for idempotency or active-run state:** cache loss would lose the
  correctness invariant.
- **Let a model choose sources or approve execution:** probabilistic output and
  untrusted evidence cannot authorize side effects.
- **Add arbitrary source URLs or force flags:** widens SSRF, configuration, and
  publication authority.
- **Create a new generic agent/MCP runtime:** the bounded product requirement is
  satisfied by one adapter and one application command boundary.

## Production Gates

- Transaction rollback, duplicate, conflicting-key, cooldown, rate-limit,
  active-slot, broker-outage, stale-claim, crash-after-run-insert, partial-run,
  and failed-source retry tests pass.
- MCP discovery, annotations, authorization denial, elicitation, injection,
  bounded output, cancellation, logging, and progress tests pass.
- Local smoke/UAT proves the adapter cannot publish, mutate sources, read
  secrets, or address Kubernetes.
- Architecture, dependency, storage, documentation, and exact-tool allowlist
  fitness checks pass with the build and complete CI suite.

## Consequences

Operators gain durable, observable manual ingestion commands without weakening
the read-only Business MCP or granting AI/infrastructure authority. The cost is
two small authoritative collections, an application dispatcher, explicit
retention policy, and the operational requirement that the normal outbox and
pipeline dispatcher runtime be available for accepted work to start.
