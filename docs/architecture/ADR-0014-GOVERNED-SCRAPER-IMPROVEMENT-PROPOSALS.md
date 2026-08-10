# ADR-0014: Governed Scraper Improvement Proposals

- Status: Accepted
- Date: 2026-08-08; amended 2026-08-09
- Scope: pipeline traceability, Qwen improvement planning, human approval, and reliable implementation dispatch

## Context

ADR-0013 permits Qwen to diagnose repeated scraper failures without tools or
mutation authority. Operators also need a durable, reviewable way to turn an
advisory into a possible engineering change. Allowing a runtime model to edit
the live filesystem, execute tests, replace code, mutate Kubernetes, or deploy
would create an unbounded prompt-injection-to-code-execution path.

## Decision

Implement the first self-improvement control plane as a proposal workflow with
human-approved, transactional implementation dispatch. The runtime still does
not generate or execute a source-code patch.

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
7. Treat `approved_for_sandbox` as authorization to atomically queue the exact
   approved scope for implementation. It is not permission to expand scope,
   merge, hot-reload, or deploy.
8. Enforce `SCRAPER_IMPROVEMENT_PROPOSALS_ENABLED=false` as the deterministic
   mutation kill switch. Read-only trace and proposal inspection remain.
9. Keep the Kubernetes base disabled. Local Sentinel may enable proposals
   against host Qwen for operator-supervised development.
10. Apply governance policy `2026-08-09.3` in the application layer after the
    planner port returns and before repository persistence. Provider output is
    never authoritative for its own policy compliance.
11. Reject plans that contain executable/CLI/rollout instructions, omit a
    required target, or mix a change type with incompatible target areas.
12. Raise understated risk deterministically: connector refactors are at least
    `medium`; access-policy reviews are `high`.
13. Inject canonical fixture, TDD, architecture, security, DDD, isolation, and
    separate-approval validation steps into every mutating proposal.
14. Persist the policy version, applied principles, required engineering
    skillsets, individual guardrail checks, tool authority, HITL requirement,
    and sandbox requirement with the proposal.
15. Project every proposal into a deterministic read-only workflow with stages
    `advisory_evidence`, `qwen_plan`, `governance`, `human_review`,
    `sandbox_testing`, `implementation`, and `deployment`.
16. Keep `canExecuteSandboxTests=false` and `canDeploy=false` in every workflow
    state until their restricted executors exist. `implementationQueueAvailable=true`
    describes durable command persistence; broker delivery availability is
    reported separately and neither flag means source-code execution exists.
17. Re-evaluate the persisted governance snapshot in the application service
    when an approval decision is submitted. UI hiding is not an authorization
    control; an unverified or failed snapshot returns policy rejection.
18. Require the current policy version. A previously approved proposal becomes
    governance-blocked after a policy revision until a new governed proposal is
    reviewed; historical audit data is not rewritten.
19. Preserve source intent and prohibit access-control circumvention. Blocked
    source proposals may recommend only explicit official RSS/API/newsletter or
    contractually approved syndication alternatives.
20. Do not reject a proposal solely because it mentions VPN or proxy. A fixed,
    operator-approved path is retained as a non-executable high-risk review and
    requires written authorization, fixed auditable egress, publisher-terms
    review, unchanged access semantics, and separate network-security approval.
    Residential proxies, rotation, CAPTCHA/identity bypass, and explicit WAF or
    access-control evasion remain deterministic rejections.
21. Run Qwen only during proposal generation. A human decision does not trigger
    a second model audit. The application still verifies the persisted policy
    version, clause results, proposal scope, current transition state, and
    authenticated actor deterministically. Approval is bound to that proposal
    and cannot expand Qwen's tool authority.
22. On approval of a mutating proposal, generate one implementation request and
    persist `implementation.status=queued` in the same MongoDB transaction as
    `scraper.improvement.implementation.requested.v1` in `event_outbox`.
23. Use proposal ID as aggregate and Kafka message key. Use
    `scraper-improvement:{proposalId}:implementation:v1` as the stable
    idempotency key so retries and concurrent decisions cannot create a second
    authority change.
24. Keep Kafka off the approval critical path. Broker or connector downtime
    leaves the committed event pending for the existing at-least-once outbox
    dispatcher and dead-letter/replay controls.
25. Minimize the integration payload to proposal/request identity, approved
    change type and target areas, approver/time, and policy version. Diagnosis,
    operator notes, prompts, model output, secrets, and article data do not
    cross this event boundary.
26. Rejection and approved `no_change` proposals do not emit implementation
    requests. No second Qwen call occurs for either decision.

## Workflow Read Model

| Proposal condition | Workflow state | Current stage | Allowed operator action |
|---|---|---|---|
| Policy allowed, status `proposed` | `awaiting_human_review` | Human review | Approve for future sandbox eligibility or reject, both with reason |
| Approved mutating proposal with queued request | `implementation_queued` | Implementation | Observe durable dispatch; no second Qwen review occurs |
| Legacy approved proposal without request | `sandbox_eligible` | Sandbox testing | Review validation specification; explicit migration/new proposal is required |
| Status `rejected` | `rejected` | Human review | Read-only audit |
| Missing/stale/unverified/failed policy snapshot | `governance_blocked` | Governance gate | Reject only; approval is blocked server-side |
| Approved `no_change` | `closed_no_change` | Sandbox testing | Read-only closure; no execution required |

The dashboard renders this projection as a horizontal stage rail and exposes
the canonical validation specification. It does not render a test or deploy
execution control because those capabilities are not implemented.
Every workflow reports `qwenReviewMode=proposal_only` and
`qwenReviewRequiredAfterHumanDecision=false`; the summary reports
`qwenReauditAfterDecision=false`. The summary also reports the always-available
transactional `implementationQueueAvailable`, runtime-configured
`implementationDispatcherAvailable`, and `implementationQueued` count.

## Governance Profile

The profile is server-owned static policy, not a model-selected skill runtime.
Skillset labels are review obligations and grant no tools or permissions.

| Category | Required values |
|---|---|
| Principles | deterministic evidence first, least authority, human approval, defense in depth, reversible change, observable audit, fail closed on policy, preserve source intent, authorized egress review, no access-control circumvention |
| Engineering skillsets | DDD/hexagonal boundaries, small clean-code changes, Twelve-Factor config, SSRF/robots security, fixture-driven TDD, prompt-injection defense, observability, isolated canary validation |
| Denied model authority | HTTP/browser, filesystem, shell, Git, secrets, broker, source mutation, Kubernetes, deployment, hot replacement |
| Mandatory execution boundary | Separate ADR and restricted sandbox; no secrets, production data, broker, or unrestricted egress |

## Capability Matrix

| Capability | Current authority | Enforcement |
|---|---|---|
| Inspect pipeline evidence | Redacted run/log/AI summaries | Trace read model and HTTP redaction adapter |
| Create improvement proposal | Existing persisted advisory only | Mongo evidence reader and unique run/source proposal |
| Recommend change areas | Allowlisted non-executable areas | Strict JSON parser and enum filtering |
| Declare policy compliance | Denied | Application-layer governance gate computes the verdict and snapshot |
| Approve or reject | Human decision with reason | OAuth subject audit and atomic proposal/outbox transaction |
| Re-audit after human decision | No Qwen call | Deterministic persisted-snapshot, scope, transition, and actor checks only |
| Dispatch approved implementation | Human-approved proposal scope only | Versioned, data-minimized transactional outbox command keyed by proposal ID |
| Edit files or generate executable diff | Denied | No filesystem, Git, patch, or execution port |
| Fetch websites or use browser | Denied | `toolMode=none`; no HTTP/browser port |
| Recommend fixed authorized VPN/static proxy review | Proposal only | Forced high risk, written authorization, HITL and separate network-security approval; no execution port |
| Recommend rotation/CAPTCHA/access-control bypass | Denied | Prompt policy and deterministic governance rejection |
| Run tests or create worktree | Denied in this phase | No shell or job-runner port |
| Hot-code replace or deploy | Denied | No Kubernetes, image, rollout, or deployment port |
| Publish broker events | Application-owned integration command only | MongoDB outbox is authoritative; asynchronous Kafka delivery is outside the decision transaction |
| Access secrets or production data | Denied | Bounded persisted evidence and redaction |

## Future Restricted Executor Gate

The current implementation ends at reliable dispatch because a proposal has no
applicable patch artifact. A source-code implementation worker requires a new
ADR and all of the following:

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
- Human approval reliably dispatches one bounded implementation request without
  a second model audit or Kafka dual write.
- Live refactoring and hot-code replacement remain intentionally unavailable
  until a restricted patch executor satisfies the future gate.

## Related Decisions

- ADR-0003: Ingestion Application Boundary and Connector Ports
- ADR-0007: Provider-Agnostic LLM Gateway and Policy Enforcement
- ADR-0012: Local Full-Stack Observability Backend
- ADR-0013: Tool-Free Agentive Scraper Advisor
