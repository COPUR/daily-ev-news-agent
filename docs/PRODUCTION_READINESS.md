# Production Readiness Status

## Completed in the repository

- Guided setup validates RSS and conservative scrape sources before saving them.
- The LLM provider, model, language, character budget, and editorial persona are
  explicit operator settings. X credentials are protected runtime secrets.
- Pipeline language now reaches generation, daily-post metadata, and the
  newsletter draft. Pipeline execution produces a draft; it does not publish.
- Newsletter authorization and per-item X publication remain human approval
  points with the existing dedupe and delivery safeguards.
- Editorial harness runs are default-off, tool-free, redacted, ledgered,
  circuit-broken after repeated provider failures, and observable through
  dashboard metrics.
- Readiness fails when persisted encrypted secrets cannot be decrypted because
  `RUNTIME_SECRETS_MASTER_KEY` is absent. Outbox dispatching is surfaced as a
  warning in development and as a production readiness failure when disabled.
- Fast verification, fixture tests, and architecture guardrails enforce the
  harness boundaries.

## External production cutovers

These items are intentionally not marked complete because they require an
environment decision and evidence outside this repository:

| Backlog | Required cutover | Completion evidence |
| --- | --- | --- |
| HARN-008 | Product decision to expose a shadow recommendation in review without making it an authorization input. | Editorial acceptance test and signed workflow decision. |
| HARN-009 | Select and operate an OpenTelemetry collector and trace backend. | Exported traces correlated with ledger IDs in the selected backend. |
| HARN-011 | Replace the local single-node `rs0` profile with a production MongoDB replica set before a multi-pod worker. | Restored backup, migration rehearsal, primary failover, and multi-replica failure drill. |
| HARN-012 | Integrate a managed secret provider with workload identity and short-lived credentials. | Pod identity policy and secret-access audit. |
| HARN-013 | Demonstrate multi-model or GPU demand before introducing a shared inference plane. | Capacity, latency, and cost measurements. |

Closing these without the listed evidence would weaken the deployment guardrails
rather than make the project production-ready.
