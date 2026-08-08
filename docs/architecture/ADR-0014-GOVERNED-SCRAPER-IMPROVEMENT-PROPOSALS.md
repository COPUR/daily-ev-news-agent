# ADR-0014: Governed Scraper Improvement Proposals

- Status: Accepted
- Date: 2026-08-08
- Scope: pipeline traceability, Qwen improvement planning, and human approval

## Context

ADR-0013 permits Qwen to diagnose repeated scraper failures without tools or
mutation authority. Operators also need a durable, reviewable way to turn an
advisory into a possible engineering change. Allowing a runtime model to edit
the live filesystem, execute tests, replace code, mutate Kubernetes, or deploy
would create an unbounded prompt-injection-to-code-execution path.

## Decision

Implement the first self-improvement control plane as a non-executable proposal
workflow.

1. Build `GET /pipeline/runs/:runId/trace` as a redacted read model over the
   authoritative pipeline run, logs, source summaries, and linked AI harness
   records.
2. Persist `correlationId`, sampled `traceId`, and sampled `spanId` on new
   pipeline records when OpenTelemetry context is available.
3. Generate proposals only from an existing persisted scraper advisory. The
   client cannot supply or replace advisory evidence.
4. Call Qwen through `llmGateway.executeTask` with task
   `scraper.improvement.proposal.v1`, `toolMode=none`, bounded JSON output,
   deterministic temperature, token limit, timeout, and target-area allowlist.
5. Store a proposal with status `proposed`, bounded rationale, target areas,
   validation steps, risk, provider/model identity, and run/source evidence.
6. Permit only `proposed -> approved_for_sandbox` or `proposed -> rejected`.
   Decisions require a reason and use the authenticated OAuth subject, or the
   explicit `local-operator` identity in local no-security mode.
7. Treat `approved_for_sandbox` as authorization for a future isolated
   validation job, not permission to edit code, merge, hot-reload, or deploy.
8. Enforce `SCRAPER_IMPROVEMENT_PROPOSALS_ENABLED=false` as the deterministic
   mutation kill switch. Read-only trace and proposal inspection remain.
9. Keep the Kubernetes base disabled. Local Sentinel may enable proposals
   against host Qwen for operator-supervised development.

## Capability Matrix

| Capability | Current authority | Enforcement |
|---|---|---|
| Inspect pipeline evidence | Redacted run/log/AI summaries | Trace read model and HTTP redaction adapter |
| Create improvement proposal | Existing persisted advisory only | Mongo evidence reader and unique run/source proposal |
| Recommend change areas | Allowlisted non-executable areas | Strict JSON parser and enum filtering |
| Approve or reject | Human decision with reason | OAuth subject audit and atomic transition |
| Edit files or generate executable diff | Denied | No filesystem, Git, patch, or execution port |
| Fetch websites or use browser | Denied | `toolMode=none`; no HTTP/browser port |
| Run tests or create worktree | Denied in this phase | No shell or job-runner port |
| Hot-code replace or deploy | Denied | No Kubernetes, image, rollout, or deployment port |
| Publish broker events | Denied | No outbox or broker port |
| Access secrets or production data | Denied | Bounded persisted evidence and redaction |

## Future Sandbox Gate

An executable validation worker requires a new ADR and all of the following:

1. Ephemeral isolated worktree created from an immutable commit.
2. gVisor, Kata, WASM, or equivalent boundary stronger than an ordinary
   application container.
3. No secrets, production database, broker, cluster-admin, or unrestricted
   egress.
4. Path allowlist, signed task specification, resource/time limits, approved
   fixtures, focused tests, full guardrails, and a generated patch artifact.
5. Separate human approvals for canary image build and deployment.
6. Immutable image rollout, health-based canary promotion, deterministic
   rollback, forensic snapshot, and kill switch.

## Consequences

- Operators can turn advisory evidence into a durable engineering proposal
  without granting Qwen runtime authority.
- Decisions are explicit, reasoned, attributable, and concurrency-safe.
- Trace records improve navigation without putting prompts or raw model output
  into telemetry.
- Live refactoring and hot-code replacement remain intentionally unavailable.

## Related Decisions

- ADR-0003: Ingestion Application Boundary and Connector Ports
- ADR-0007: Provider-Agnostic LLM Gateway and Policy Enforcement
- ADR-0012: Local Full-Stack Observability Backend
- ADR-0013: Tool-Free Agentive Scraper Advisor
