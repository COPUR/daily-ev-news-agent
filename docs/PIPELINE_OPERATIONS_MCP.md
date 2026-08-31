# Governed Pipeline Operations MCP

The project-scoped `daily_ev_pipeline_ops` server lets a verified local operator
preview, request, observe, and selectively retry ingestion work. It is a local
STDIO adapter, not an HTTP or remote MCP endpoint. The read-only
`daily_ev_business` server remains unchanged.

## Authority boundary

The server exposes exactly four tools:

| Tool | Effect | Human form |
| --- | --- | --- |
| `preview_pipeline_run` | Validate a bounded enabled-source set and report policy blockers | No |
| `trigger_ingestion_pipeline` | Atomically accept one ingestion-only command | Required |
| `get_pipeline_run_status` | Read the caller's minimized receipt, delivery, stage, trace, counters, and source outcomes | No |
| `retry_failed_sources` | Accept a new command using only failed source IDs persisted by the referenced run | Required |

The MCP process never executes the pipeline. An accepted command transaction
contains its immutable receipt, append-only audit decision, and canonical
`pipeline.operation.requested.v1` outbox event. The application dispatcher can
claim it only after normal outbox delivery reaches `dispatched`. It then uses
the stable run ID, the same runtime lease as scheduled ingestion, the validated
source allowlist, `respectPolling=false`, and `skipPublishing=true`.

Arguments cannot select URLs, selectors, prompts, configuration, providers,
publishing, pods, brokers, schedulers, secrets, or force/override behavior.
Source count is capped at 20, only one manual command may be active, cooldown is
five minutes, and one actor may accept at most six commands per hour.

## Local setup

1. Build the Node runtime and ensure the configured MongoDB is a replica set or
   `mongos`.
2. Run the API application with the normal outbox dispatcher, broker, and
   pipeline operations dispatcher enabled.
3. Obtain a short-lived internal operator JWT through the existing passkey or
   recovery authentication workflow. Export it only in the launching process:

   ```bash
   export PIPELINE_MCP_OPERATOR_TOKEN='<short-lived-internal-token>'
   export PIPELINE_MCP_MONGODB_URI='mongodb://127.0.0.1:27018/daily_ev_news_agent?replicaSet=rs0&directConnection=true'
   ```

4. Enable `[mcp_servers.daily_ev_pipeline_ops]` in `.codex/config.toml` and
   restart the local MCP client. The registration is disabled by default so a
   missing token cannot create a noisy or weaker startup path.

Never put the token value in `.env`, `.codex/config.toml`, a tool argument,
shell history, logs, or documentation. The runtime validates JWT signature,
issuer, audience, expiry, active token record, and token hash on every call,
then maps the identity to the server-owned `pipeline:execute` scope.

## Command lifecycle

1. Preview resolves backend-owned enabled sources and current policy state.
2. A mutation builds a normalized request SHA-256 and exact confirmation phrase.
3. The MCP client presents a fresh form. Decline/cancel creates no command.
4. Acceptance rechecks policy inside the MongoDB transaction.
5. Identical `(actor, operation, idempotencyKey, requestHash)` retries return the
   original command and run IDs. A changed hash returns
   `pipeline_idempotency_conflict`.
6. Broker delay leaves the command in `accepted`; no work is lost. A dead
   outbox row becomes a terminal safe failure.
7. Dispatcher claims are recoverable. If a stable run already exists after a
   crash, reconciliation advances that run rather than starting another.

Status values are `accepted`, `dispatching`, `running`, `completed`, `partial`,
or `failed`. Results omit raw logs, raw errors, scraped text, URLs, model
payloads, credentials, and secret/configuration values.

## Verification and smoke

From `nodejs/`:

```bash
npm run test:tdd:mcp
npm run mcp:pipeline-operations:guardrails
npm run test:uat:pipeline-operations
npm run smoke:mcp:pipeline-operations
```

The smoke test is read-only by default. `PIPELINE_MCP_INDUCE=true` exercises the
mutation flow but declines its form. A real command requires both that flag and
`PIPELINE_MCP_CONFIRM_MUTATIONS=true`; use them only with an explicit operator
decision. `PIPELINE_MCP_SMOKE_SOURCE_IDS_CSV` narrows preview/trigger to approved
source IDs, and `PIPELINE_MCP_STATUS_COMMAND_ID` enables an optional status read.

## Operations and failure triage

- `accepted` plus outbox `pending|failed`: inspect broker health and the event
  outbox dispatcher. Do not create a second idempotency key.
- `dispatching` beyond the configured claim TTL: the application dispatcher
  requeues it or reconciles the stable run ID automatically.
- `failed` with `pipeline_outbox_dead`: investigate dead-letter delivery before
  a new human-confirmed command.
- `partial`: use `retry_failed_sources`; never copy or replace the source set.
- `pipeline_active_command`, `pipeline_active_run`, `pipeline_cooldown`, or
  `pipeline_rate_limited`: wait for the authoritative condition to clear.

The technical Grafana report includes
`daily_ev_news_pipeline_operations_dispatch_cycles_total` and
`daily_ev_news_pipeline_operations_dispatch_actions_total`. Labels are bounded
and never contain actor, source, command, run, token, or error values.

See [ADR-0021](architecture/ADR-0021-GOVERNED-PIPELINE-OPERATIONS-MCP.md) for the
decision, threat model, failure matrix, and rejected alternatives.
