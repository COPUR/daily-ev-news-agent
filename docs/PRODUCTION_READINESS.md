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
- Public readiness coalesces concurrent probes, requires a writable MongoDB
  primary, and observes the durable broker lifecycle under a bounded response
  deadline. Production requires an authenticated TLS RabbitMQ path.
- Prometheus uses a dedicated minimal listener whose Kubernetes ingress is
  limited to the admitted monitoring namespace; the public API `/metrics`
  compatibility route remains protected by OAuth DPoP and operations scope.
- Kustomize content-hashes both ConfigMap and Secret generator inputs, ensuring
  settings and credential rotation replace the singleton pod rather than leave
  stale environment variables running.
- Deployment inventory/pruning and provider-side credential revocation remain
  mandatory: a content hash rolls the pod but does not delete an older generated
  Secret or invalidate its credential.
- Fast verification, fixture tests, and architecture guardrails enforce the
  harness boundaries.

## External production cutovers

These items are intentionally not marked complete because they require an
environment decision and evidence outside this repository:

| Backlog | Required cutover | Completion evidence |
| --- | --- | --- |
| HARN-008 | Product decision to expose a shadow recommendation in review without making it an authorization input. | Editorial acceptance test and signed workflow decision. |
| HARN-009 | Select and operate an OpenTelemetry collector and trace backend. | Exported traces correlated with ledger IDs in the selected backend. |
| REL-001 | Replace the local single-node `rs0` profile with a production MongoDB replica set before a multi-pod worker. | Restored backup, migration rehearsal, primary failover, and multi-replica failure drill. |
| REL-002 | Enable MongoDB TLS/authentication and least-privilege workload/backup identities. | Rotation and denied-access tests pass without a shared admin credential. |
| REL-003 | Establish retained snapshot/PITR and isolated restore rehearsals. | RPO/RTO, checksum, restore, and reconciliation evidence pass. |
| PLAT-005 | Integrate a managed secret provider with workload identity and short-lived credentials. | Workload identity policy, rotation, and secret-access audit. |
| HARN-013 | Demonstrate multi-model or GPU demand before introducing a shared inference plane. | Capacity, latency, and cost measurements. |

Closing these without the listed evidence would weaken the deployment guardrails
rather than make the project production-ready.
