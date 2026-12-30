# AI Harness Backlog

Status values: `done`, `ready`, `blocked`, `later`.

| ID | Priority | Status | Deliverable | Acceptance Criteria |
| --- | --- | --- | --- | --- |
| HARN-001 | P0 | done | Task-aware LLM gateway | Named task and capability policy are validated; tool mode is denied until a tool adapter exists. |
| HARN-002 | P0 | done | Editorial recommendation contract | Untrusted evidence is framed as data; output is typed, citation-bound, DLP-checked, and non-mutating. |
| HARN-003 | P0 | done | Engineering harness guide | Root guide documents boundaries, verification, and failure-handling rules. |
| HARN-004 | P0 | done | Fast feedback sensor | `npm run verify:fast` runs build, architectural/dependency checks, and harness tests. |
| HARN-005 | P1 | done | Harness run ledger | The MongoDB ledger stores runs, steps, and evaluations with redacted traces and correlation IDs. |
| HARN-006 | P1 | done | Shadow-mode orchestration | Default-off, bounded observation runs after deterministic ranking; failures cannot change selection, approval, drafts, or publication state. |
| HARN-007 | P1 | done | Approved behavioural fixtures | Versioned CI fixtures cover injection, citation drift, malformed output, numeric-evidence fidelity, DLP, locale, and provider outage. Semantic factuality remains an editorial-review responsibility. |
| HARN-008 | P1 | later | Approval integration | Validated draft is added to newsletter review; only authenticated approval can authorize publication. |
| HARN-009 | P1 | done | OpenTelemetry collector/backend selection & trace correlation | Selected `otel-collector-tempo` / `grafana-tempo` OTLP boundary exports redacted spans correlating `pipeline.run_id`, `outbox.event_id`, and `harness.ledger_id` under one W3C `traceId` (`ADR-0023`). |
| HARN-010 | P1 | done | Kill switch and circuit breaker | `AI_HARNESS_SHADOW_MODE=disabled` halts new work. A provider/model circuit opens after bounded execution failures, retains ledger outcomes, and leaves deterministic publication fail-open. |
| HARN-011 | P2 | ready | Dedicated Kubernetes worker | Deploy as a separately scalable worker against the MongoDB replica set after capacity and ownership are approved. |
| HARN-012 | P2 | later | Secret-store integration | Worker receives scoped, short-lived secrets from a managed store rather than broad environment injection. |
| HARN-013 | P3 | later | Shared inference plane | Internal vLLM/KServe/llm-d service is introduced only with measured GPU or multi-model demand. |

## Engineering Harness Backlog

| ID | Priority | Status | Deliverable | Acceptance Criteria |
| --- | --- | --- | --- | --- |
| ENG-001 | P0 | done | `AGENTS.md` | Agent-readable repository constraints, commands, and change checklist are present. |
| ENG-002 | P0 | done | Actionable fast verification | Local composite command fails on type, boundary, dependency, or harness contract regressions. |
| ENG-003 | P1 | done | Machine-readable guardrail output | Guardrail scripts expose stable diagnostic IDs and remediation text for automation. |
| ENG-004 | P1 | done | Architecture fitness extensions | Guardrails forbid direct provider, publishing, outbox, and persistence boundary bypasses outside the dedicated ledger adapter. |
| ENG-005 | P2 | later | Advisory semantic review | Scoped, non-blocking model review identifies semantic duplication and overengineering after deterministic checks. |
| ENG-006 | P2 | later | Continuous drift sensors | Scheduled checks report dependency, architecture, coverage, and deployment-policy drift. |
