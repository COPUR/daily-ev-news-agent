# Editorial HITL MCP

The `daily_ev_editorial_hitl` MCP server prepares recent Tesla news as guarded X
drafts, collects an explicit human editorial decision, and can publish one
approved immutable draft after a second human confirmation. It is deliberately
separate from the read-only Business Intelligence MCP.

## Lifecycle

```text
recent new Tesla article
  -> MCP sampling/createMessage (localization + translation, maxTokens=900)
  -> MCP sampling/createMessage (evidence/style homologation, maxTokens=900)
  -> deterministic JSON, grounding, DLP, URL, and length validation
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
| `prepare_tesla_x_drafts` | Creates idempotent `pending_approval` drafts through client-controlled MCP Sampling | New Tesla articles only, 5 records, two sequential tool-free calls per record, 900 tokens per call |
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

- Model and provider authority belongs to the MCP client. The server supplies an
  advisory `qwen3.8:latest` hint, which the client may ignore.
- Built-in client path: `sampling/createMessage -> editorial sampling callback
  -> llmGateway -> selected provider adapter`.
- Supported built-in callback providers: `ollama`, `local`, `anthropic`,
  `openai`, `huggingface`, and `xai`. Other MCP hosts may implement the standard
  Sampling callback with their own provider SDK.
- The model receives bounded title, summary, full text, extracted facts,
  entities, topic, language, and source URL.
- Raw HTML, secrets, source configuration, X credentials, and shell/browser
  capabilities are excluded.
- The versioned `steerf0cus-communication-v1` policy performs a sampled
  localization/translation draft followed by a sampled fail-closed
  evidence-editor homologation pass. Model-call amplification is capped at ten
  calls per tool invocation and no model is called after human approval.
- Every Sampling request uses `maxTokens=900`, `includeContext=none`, and no
  tools. The client may choose fewer output tokens but must never raise the cap.
- Premium output is bounded by `X_PREMIUM_POST_MAX_CHARACTERS` (default and hard maximum 1,200).
  This Unicode-character validation is independent from the 900-token sampling
  ceiling.
  A source URL is optional in public text; if present, only the approved source
  URL is accepted. The source is always retained in the immutable draft record.
- Output passes deterministic JSON-object, length, URL allowlist, numeric grounding, generic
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

The smoke client registers both form elicitation and Sampling handlers. Choose
the client-side provider without changing the MCP server:

```bash
EDITORIAL_SAMPLING_PROVIDER=ollama \
EDITORIAL_SAMPLING_MODEL=qwen3.8:latest \
EDITORIAL_MCP_INDUCE=true \
  ./scripts/ide/npm24.sh --prefix ./nodejs run smoke:mcp:editorial-hitl
```

Available callback settings are:

| Variable | Default | Purpose |
| --- | --- | --- |
| `EDITORIAL_SAMPLING_PROVIDER` | `ollama` | `ollama`, `local`, `anthropic`, `openai`, `huggingface`, or `xai` |
| `EDITORIAL_SAMPLING_MODEL` | provider default | Optional client-selected model ID; Ollama defaults to `qwen3.8:latest` and Anthropic to `claude-sonnet-5` |
| `EDITORIAL_SAMPLING_ENDPOINT_URL` | provider default | Optional client-side endpoint override |
| `EDITORIAL_SAMPLING_TIMEOUT_SECONDS` | `300` | Per-call client timeout, clamped to 5-600 seconds |

Provider credentials stay in the client process environment or its secret
manager. The built-in callback calls every provider through `llmGateway`; it
does not introduce provider SDKs into the MCP server. A Claude-hosted or Python
MCP client can instead register its own `sampling/createMessage` callback and
return a standard assistant text result; the server contract remains the same.

No credential-bearing value belongs in `.codex/config.toml`. Override
`EDITORIAL_MCP_MONGODB_URI` through the server launch environment when
necessary. Model IDs, provider endpoints, and provider credentials belong only
to the Sampling client.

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
- Draft preparation fails before candidate processing if the client does not
  advertise MCP Sampling.
- The server has no provider SDK, provider endpoint, model selection, or model
  credential authority.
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
