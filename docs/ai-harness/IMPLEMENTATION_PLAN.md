# AI Harness Implementation Plan

Status: implemented baseline; production cutovers remain

## Objective

Introduce a production-grade AI harness for the Daily EV News Agent without
turning its deterministic workflows into an autonomous system. The first task,
`editorial.recommendation.v1`, produces a validated recommendation or draft from
approved article evidence. It cannot invoke tools or mutate external state.

## Current Observation

| Area | Existing capability | Remaining constraint or next gate |
| --- | --- | --- |
| Model boundary | `services/llmGateway` provides task-aware provider strategies and DLP policy audits. | Tool use remains denied until a dedicated audited adapter is introduced. |
| Editorial safety | `editorial.recommendation.v1` frames source data as untrusted and validates JSON, URLs, and DLP; approved fixtures cover the documented safety matrix. | Semantic factuality remains an editorial-review responsibility. |
| Workflow state | Pipeline runs, newsletter approval, publication reservations, and redacted harness runs are durable. | Shadow observations must remain bounded and cannot become approval or publishing inputs. |
| Development controls | CI runs architecture, DDD, dependency, migration, tests, UAT, eventing-topology, Docker, and CodeQL checks; the agent guide, fast sensor, and fixtures exist. | Extend deterministic sensors when a recurring uncovered boundary failure is found. |
| Kubernetes | The local profile is non-root, read-only, and uses network policy. | The API pod retains broad HTTPS egress for ingestion; a future harness worker must be isolated. |
| Inference | A local model compatibility service is available behind the LLM gateway. | Shared GPU inference needs an internal model plane only after measured demand. |

## Operating Model

```mermaid
flowchart LR
  evidence[Approved article evidence] --> context[Versioned context assembler]
  spec[Task specification and policy] --> context
  context --> gateway[LLM gateway task execution]
  gateway --> validate[Deterministic output validation]
  validate --> ledger[Durable harness run ledger]
  ledger --> review[Editorial approval]
  review --> publish[Existing publication service]
  gateway -. no tools or mutation .-> denied[Denied capabilities]
```

The product harness controls AI behaviour. The engineering harness controls code
changes through guides, deterministic feedback sensors, evaluation fixtures, and
human review. Neither replaces the other.

## Delivery Sequence

### Phase 1: Tool-Free Foundation

- [x] Add `AGENTS.md`, the engineering-harness guide, and this plan/backlog.
- [x] Add a task-aware LLM gateway API. It accepts a capability policy and rejects
  tool execution until a dedicated, audited tool adapter exists.
- [x] Implement `editorial.recommendation.v1` with a versioned output schema,
  untrusted-source framing, exact source citations, DLP checks, and focused
  tests.

Exit criteria: no model output can publish, retrieve, execute, or mutate state.

### Phase 2: Durable Shadow Mode

- [x] Add authoritative `ai_harness_runs` MongoDB documents with bounded embedded
  step/evaluation evidence, task/policy/provider metadata, input hashes,
  redaction, status, latency, and correlation IDs.
- [x] Execute a default-off, bounded editorial recommendation after deterministic
  ranking without changing selection, approval, drafts, or publication state.
- [ ] Emit lifecycle events only from a committed transactional outbox record.

Exit criteria: each run is auditable through a redacted trace linked to the
authoritative article and pipeline run, and does not change newsletter or
publishing state.

### Phase 3: Evaluation and Approval

- [x] Add versioned, human-reviewable fixtures for injection attempts, unsupported
  numeric claims, malformed JSON, secret-like output, citation drift, Turkish
  output, and provider failure. Semantic factuality remains subject to editorial
  review rather than a claim of deterministic proof.
- [x] Make `test:harness` a CI gate and add harness metrics to the dashboard.
- Allow a validated draft to enter the existing newsletter approval workflow;
  retain explicit approval before publication.

Exit criteria: deterministic safety tests pass in CI and a human remains the
sole authority for any external action.

### Phase 4: Production Isolation

- Move production from the local single-member `rs0` profile to a multi-member or
  managed MongoDB replica set before introducing a separate worker. Validate
  majority writes, primary failover, connection-pool budgets, restore, and
  concurrent lease behavior first.
- Deploy `editorial-harness-worker` with a distinct ServiceAccount, no mounted
  Kubernetes token, read-only root filesystem, default-deny egress, and access
  only to DNS, the internal model service, MongoDB, and the approved event broker.
- Add a runtime kill switch, provider circuit breaker, and failure drills.

Exit criteria: the worker can be disabled without data loss and cannot reach
unapproved services.

### Phase 5: Shared Inference When Justified

Add an internal vLLM/KServe/llm-d plane only after measurements show a need for
multiple models, GPU concurrency, latency-sensitive workload, controlled model
rollout, or data-residency requirements. The application keeps its current
model-neutral gateway contract.

## Explicit Non-Goals

- Generic agent runtime, MCP server, browser, shell, vector memory, or
  multi-agent orchestration.
- Direct model access to credentials, Kubernetes, brokers, catalog/CPO data,
  source configuration, or publishing APIs.
- Public inference endpoints for internal harness traffic.
