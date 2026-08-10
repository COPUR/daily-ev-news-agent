# Editorial HITL MCP

The `daily_ev_editorial_hitl` MCP server prepares recent Tesla news as guarded X
drafts, collects an explicit human editorial decision, and can publish one
approved immutable draft after a second human confirmation. It is deliberately
separate from the read-only Business Intelligence MCP.

## Lifecycle

```text
recent new Tesla article
  -> local Qwen rewrite through llmGateway
  -> posted_news(status=pending_approval)
  -> MCP review form elicitation
  -> posted_news(status=approved|rejected)
  -> MCP publication form elicitation (exact text + SHA-256 + @steerf0cus)
  -> OAuth account/scope/expiry preflight
  -> posted_news(status=posting)
  -> X create + verify
  -> posted_news(status=posted|failed|uncertain)
```

Editorial approval alone does not publish. `publish_tesla_x_draft` is a separate
destructive/open-world command and always performs a new MCP form elicitation.
The X SDK and encrypted token repository remain infrastructure adapters; no MCP
tool receives a credential or accepts a token as input.

## Tools

| Tool | Effect | Bound |
| --- | --- | --- |
| `list_tesla_x_approval_queue` | Reads minimized draft projections | 72 hours, 5 records |
| `prepare_tesla_x_drafts` | Creates idempotent `pending_approval` drafts | New Tesla articles only, 5 records, sequential model calls |
| `review_tesla_x_draft` | Approves or rejects one pending draft | No decision in tool arguments; review form elicitation is mandatory |
| `publish_tesla_x_draft` | Publishes exact stored text for one approved draft | No confirmation in tool arguments; a second form elicitation is mandatory |

The review form displays the bounded draft and source URL, asks for a reviewer
identifier and decision, and requires an exact phrase containing the draft ID.
The confirmation is stored only as SHA-256 in `approvalHistory`; plaintext is
not persisted. A client without MCP form elicitation cannot approve a draft.

The publication form displays the complete X text, account, source URL, and
content SHA-256. It requires the exact phrase
`PUBLISH_X|<draftId>|<contentHash>|@steerf0cus`. The application repeats OAuth
account, scope, and expiry checks, then conditionally transitions only an
`approved` or explicitly retryable `failed` row to `posting`. A model is never
called after either human decision. `uncertain` delivery is not retried.

## Model and Data

- Default model: `qwen3.5:latest`.
- Provider path: `XPostRewriteAgent -> llmGateway -> local endpoint`.
- The model receives bounded title, summary, full text, extracted facts,
  entities, topic, language, and source URL.
- Raw HTML, secrets, source configuration, X credentials, and shell/browser
  capabilities are excluded.
- The versioned `steerf0cus-communication-v1` policy performs a local Qwen
  engineering draft followed by a fail-closed evidence-editor pass. Model-call
  amplification is bounded and no model is called after human approval.
- Premium output is bounded by `X_PREMIUM_POST_MAX_CHARACTERS` (default and hard maximum 1,200).
  A source URL is optional in public text; if present, only the approved source
  URL is accepted. The source is always retained in the immutable draft record.
- Output passes JSON Schema, length, URL allowlist, numeric grounding, generic
  PR-style, unsupported first-person, PII, secret-literal, and prompt-policy
  checks before entering HITL review.

## Local Operation

Keep the Kubernetes MongoDB loopback forward available:

```bash
kubectl --context docker-desktop -n daily-ev-news \
  port-forward --address 127.0.0.1 service/mongodb 27018:27017
```

Build and run a protocol smoke:

```bash
./scripts/ide/npm24.sh --prefix ./nodejs run build
./scripts/ide/npm24.sh --prefix ./nodejs run smoke:mcp:editorial-hitl
```

To induce preparation explicitly during a local smoke:

```bash
EDITORIAL_MCP_INDUCE=true \
  ./scripts/ide/npm24.sh --prefix ./nodejs run smoke:mcp:editorial-hitl
```

No credential-bearing value belongs in `.codex/config.toml`. Override
`EDITORIAL_MCP_MONGODB_URI`, `EDITORIAL_MCP_MODEL`, or `LOCAL_LLM_BASE_URL`
through the launching process environment when necessary.

The STDIO process also needs `RUNTIME_SECRETS_MASTER_KEY` in its launch
environment so it can decrypt the existing DB-backed X OAuth client and token
records. The value is inherited at runtime and is never persisted in Codex
configuration. Restart Codex or open a new task after changing
`.codex/config.toml`.

The launcher defaults to `EDITORIAL_MCP_EXECUTION_MODE=auto`. If the local
`daily-ev-news-agent-0` pod contains the compiled MCP entrypoint, it runs the
STDIO process inside that pod with `kubectl exec -i`; the runtime vault key and X
tokens never leave Kubernetes. If Kubernetes is unavailable, `auto` falls back
to the local process. Set `EDITORIAL_MCP_EXECUTION_MODE=kubernetes` to disable
that fallback and fail closed. Context, namespace, and pod can be overridden
with `EDITORIAL_MCP_K8S_CONTEXT`, `EDITORIAL_MCP_K8S_NAMESPACE`, and
`EDITORIAL_MCP_K8S_POD`.

## Grok Custom Connector

The optional Streamable HTTP adapter is started explicitly:

```bash
EDITORIAL_MCP_HTTP_HOST=127.0.0.1 \
EDITORIAL_MCP_HTTP_PORT=3001 \
EDITORIAL_MCP_PUBLIC_URL=http://127.0.0.1:3001/mcp \
EDITORIAL_MCP_OAUTH_ISSUER=http://127.0.0.1:8080/realms/daily-ev \
EDITORIAL_MCP_OAUTH_AUDIENCE=http://127.0.0.1:3001/mcp \
./scripts/ide/npm24.sh --prefix ./nodejs run mcp:editorial-hitl:http
```

This loopback example is for local protocol testing only. Grok requires a
publicly reachable URL. A non-loopback deployment fails startup unless
`EDITORIAL_MCP_PUBLIC_URL` uses HTTPS. Configure the authorization server to
issue an audience-bound token and these scopes:

- `daily-ev:editorial:read`
- `daily-ev:editorial:review`
- `daily-ev:x:publish`

Remote review and publication actors are derived from the validated OAuth
`sub`; form-entered labels are not authoritative. Register the callback URL
shown by Grok with the authorization server, then add the public `/mcp` URL at
`grok.com/connectors`. Do not expose the local port through an unauthenticated
quick tunnel.

Tesla's in-vehicle Grok beta does not currently document custom MCP connector
execution. Use the Grok web/mobile client for this connector until Tesla/xAI
document that vehicle capability.

## Security Boundary

- Local STDIO is the default; Streamable HTTP is an explicit separate process.
- Codex write-tool approval remains enabled.
- Human review and public X publication each require MCP form elicitation.
- Preparation is idempotent by article and language.
- Approval and publication activation are conditional MongoDB updates with
  append-only history.
- Scraped and generated text is always marked untrusted.
- The publish port exposes only preflight and exact-text post operations. Source
  mutation, secret reads, filesystem, shell, browser, scheduler, eventing, and
  infrastructure controls remain unavailable.
- Remote HTTP requires signed OAuth Bearer tokens with issuer, audience, expiry,
  subject, and per-action scope checks; anonymous HTTP fails closed.

Run `npm run mcp:editorial-hitl:guardrails` from `nodejs/` to verify this
boundary.
