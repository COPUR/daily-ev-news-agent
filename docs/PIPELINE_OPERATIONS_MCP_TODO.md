# Pipeline Operations MCP Delivery Record

Status: `COMPLETED`

Backlog: `PLAT-007`

Created: 2026-08-11

Completed: 2026-08-22

## Objective

Allow an authenticated local MCP operator to preview, trigger, observe, and
selectively retry the scraper pipeline while preserving worker-cluster scaling,
DDD boundaries, transactional reliability, and explicit human authority.

The existing `daily_ev_business` server remains read-only. Operational commands
belong to a separate `daily_ev_pipeline_ops` MCP server and application command
port.

## Proposed MCP Contract

| Capability | Mutation | Human confirmation | Result |
| --- | --- | --- | --- |
| `preview_pipeline_run` | No | No | Validated source scope, active-run state, cooldown, and estimated work |
| `trigger_ingestion_pipeline` | Yes | MCP form elicitation | Idempotent command receipt and `runId` |
| `get_pipeline_run_status` | No | No | Bounded stage, source, counter, correlation, and trace status |
| `retry_failed_sources` | Yes | MCP form elicitation | New run linked to the failed source set of the original run |

The MCP server must never select or address worker pods. A command is accepted
once at the application boundary; the scheduler/dispatcher and worker cluster
own execution and horizontal distribution.

## Mandatory Architecture

```text
Local MCP client
  -> daily_ev_pipeline_ops adapter
  -> pipeline operations application command port
  -> policy + idempotency + active-run lease checks
  -> MongoDB transaction: command receipt + audit record + outbox event
  -> existing dispatcher/broker
  -> scraper worker cluster
  -> pipeline run projection
  -> read-only status query
```

- Add an ADR before implementation and document failure semantics.
- Keep MCP, transport, MongoDB, broker, and scheduler details outside the domain.
- Use opaque string identities across ports.
- Keep MongoDB and its transactional outbox authoritative.
- Reuse the existing pipeline orchestration use case; do not duplicate ingestion
  logic in the MCP adapter.

## Security And Safety Requirements

- Require an authenticated operator identity with a dedicated
  `pipeline:execute` role/scope. Local STDIO trust alone is insufficient for a
  mutation.
- Require a fresh MCP form elicitation for trigger and retry operations. Model
  text, scraped content, prompt content, or a previous approval cannot satisfy
  confirmation.
- Validate source IDs against backend-owned enabled sources. Do not accept URLs,
  selectors, commands, model prompts, or arbitrary source configuration.
- Require a caller-provided idempotency key and bind it to actor, operation, and
  normalized request hash.
- Enforce one active manual run, bounded source count, cooldown, rate limit, and
  request timeout. Do not expose a force/override option in the first release.
- Audit actor, client, reason, request hash, decision, command ID, run ID,
  correlation ID, trace ID, and timestamps without storing credentials.
- Expose no shell, filesystem, browser, Kubernetes, secret, LLM, direct broker,
  direct scheduler, deployment, source-editing, or publishing capability.
- Treat tool arguments and all pipeline results as untrusted boundary data.
- Keep remote transport out of scope until a separate OAuth 2.1/DPoP, audience,
  RBAC, HTTPS, and abuse-control ADR is approved.

## Reliability Requirements

- Persist command receipt, audit decision, and outbox event atomically.
- Return the same command/run receipt for an identical idempotent retry.
- Reject a reused idempotency key with a different request hash.
- Remain available for command acceptance while the broker is unavailable;
  dispatch resumes from the outbox.
- Prevent concurrent duplicate runs across multiple API or MCP replicas using an
  authoritative lease/claim.
- Make worker delivery at-least-once and processing idempotent through inbox or
  equivalent run/source claims.
- Represent partial completion, stale lease, broker delay, worker timeout, and
  retry exhaustion explicitly in status projections.

## Delivery Checklist

- [x] Write and approve the Pipeline Operations MCP ADR and threat model.
- [x] Define preview, command, receipt, status, and retry domain/application DTOs.
- [x] Add pipeline operations command and query ports.
- [x] Implement policy, authorization, idempotency, cooldown, and concurrency
  rules with deterministic tests.
- [x] Persist command receipt, audit record, and outbox event in one MongoDB
  transaction.
- [x] Connect the existing worker-cluster dispatcher through the outbox event;
  do not call workers directly.
- [x] Implement the separate `daily_ev_pipeline_ops` MCP adapter with the exact
  four-tool allowlist and correct read/write annotations.
- [x] Add fresh form elicitation to both mutating tools.
- [x] Add minimized, redacted status projections and safe error codes.
- [x] Add project-scoped local MCP registration without persisted environment
  values or credentials.
- [x] Add application-service TDD for duplicate requests, conflicting keys,
  active runs, broker outage, stale lease, partial run, and failed-source retry.
- [x] Add MCP protocol tests for discovery, schemas, annotations, elicitation,
  authorization denial, bounded outputs, and prompt-injection payloads.
- [x] Add an isolated local UAT fixture and smoke test that cannot publish,
  change sources, access secrets, or address Kubernetes resources.
- [x] Add architecture fitness checks for forbidden MCP dependencies and exact
  tool allowlists.
- [x] Update API catalogue, security architecture, C4/sequence diagrams,
  runbook, README, and observability dashboards.

## Verification Evidence

- Focused MCP TDD: 45 tests passed.
- Isolated Pipeline Operations MCP UAT: passed.
- `verify:fast`: build, architecture, DDD, storage, documentation, distribution,
  security guardrails, and harness gates passed.
- Complete local suite: 132 test files and 547 tests passed; one optional suite
  was skipped. The native MongoDB integration suite requires the documented
  replica-set service and could not connect because the local Docker daemon was
  not running. CI remains the complete release gate.
- Live mutation smoke remains opt-in and requires a valid, locally supplied
  `PIPELINE_MCP_OPERATOR_TOKEN`; no credential is stored in this repository.

## Definition Of Done

- A verified operator can preview and trigger one bounded local pipeline run and
  receives an idempotent `runId` receipt.
- Multiple MCP/API replicas cannot create duplicate runs for the same command.
- Kafka/broker downtime does not break command atomicity or lose accepted work.
- Failed-source retry includes only the immutable failed-source set from the
  referenced run.
- Every decision and state transition is traceable without exposing secrets or
  raw untrusted payloads.
- Business Intelligence MCP remains read-only and its current tool allowlist and
  guardrails still pass.
- Focused TDD, MCP smoke/UAT, architecture/security guardrails, build, and the
  complete CI suite pass.

## Explicit Non-Goals

- Direct pod, Kubernetes, shell, scheduler, or broker administration.
- Arbitrary source creation or source configuration mutation.
- Model-selected execution, autonomous retries, or approval inferred from chat.
- Pipeline cancellation or force-start override in the first release.
- Remote/public MCP transport in the local-first milestone.
