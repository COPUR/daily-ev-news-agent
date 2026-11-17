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
  -> MCP publication form elicitation (exact text + SHA-256 + configured @ev_news_editorial)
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
`PUBLISH_X|<draftId>|<contentHash>|@<EXPECTED_X_USERNAME>` (defaulting to `@ev_news_editorial`). The application repeats OAuth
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
- The versioned `editorial-communication-v1` policy performs a sampled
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

## Logging and Progress

All four editorial tools advertise MCP logging and emit request-scoped progress
when the client supplies a progress callback. Draft preparation reports bounded
candidate-query, localization, homologation, deterministic-validation, and
completion stages. Review and publication report that they are waiting for a
human form response, but notifications never include the form, decision,
confirmation phrase, draft, or publication content.

Notification guardrails are enforced in one adapter-layer context:

- fixed allowlisted stage codes and messages only;
- bounded integer counters only—no arbitrary strings from inputs, model output,
  provider errors, storage records, or humans;
- strictly increasing 0-100 progress bound to the request's opaque progress
  token;
- at most 32 logging and 32 progress notifications per tool call;
- best-effort notification delivery, so UI transport failure cannot alter draft,
  review, or delivery state;
- cancellation checks before candidate/model work and before confirmed review
  or publication begins; once an irreversible publication call starts, delivery
  reconciliation remains authoritative;
- Sampling requests inherit the tool cancellation signal and have a bounded
  five-minute per-request timeout.

The TypeScript server uses `sendLoggingMessage()` as the equivalent of FastMCP
`context.info()`, and request-scoped `notifications/progress` as the equivalent
of `context.report_progress()`. The bundled CLI smoke client registers both
callbacks, prints live status to stderr, resets its inactivity timeout on
progress, bounds and redacts displayed logging payloads again, and retains a
one-hour absolute ceiling for the bounded multi-call Sampling workflow.

## Roots Boundary

The current MCP Root contract accepts local `file://` files/directories. The
editorial queue and source news used by these tools are authoritative MongoDB
records, so no existing editorial tool reads a client filesystem or treats a
database document as a synthetic file.

For a future explicitly approved file-backed news/newsletter adapter,
`isGeneratedNewsAllowed()` checks the intersection of a server-owned allowlist
and the client's current `roots/list` response. Missing capability, empty or
oversized lists, timeout, remote/ambiguous URIs, traversal, and path-prefix
confusion all deny access. The check is made per operation rather than cached,
so a client's `notifications/roots/list_changed` takes effect on the next
authorization decision. A real file adapter must additionally prevent symlink
and time-of-check/time-of-use attacks at the open boundary.

The bundled smoke advertises Roots and can expose only explicitly supplied
locations:

```bash
DAILY_EV_MCP_ROOTS_CSV=/absolute/path/to/approved-news,/absolute/path/to/approved-newsletters \
  ./scripts/ide/npm24.sh --prefix ./nodejs run smoke:mcp:editorial-hitl
```

An unset value returns no Roots and grants no future filesystem access.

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

The smoke client registers form elicitation, Sampling, logging, and progress
handlers. Choose the client-side provider without changing the MCP server:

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
EDITORIAL_MCP_TENANCY_MODE=single-tenant \
EDITORIAL_MCP_OAUTH_ISSUER=http://127.0.0.1:8080/realms/daily-ev \
EDITORIAL_MCP_OAUTH_AUDIENCE=http://127.0.0.1:3001/mcp \
./scripts/ide/npm24.sh --prefix ./nodejs run mcp:editorial-hitl:http
```

This loopback example is for local protocol testing only. Grok requires a
publicly reachable URL. A non-loopback deployment fails startup unless
`EDITORIAL_MCP_PUBLIC_URL` uses HTTPS.

The bind and advertised URL are coupled fail closed: a loopback public URL must
use the same exact loopback bind. Prefer a co-located HTTPS reverse proxy with
the MCP listener still bound to loopback. If the listener must bind to a
non-loopback or wildcard address, set
`EDITORIAL_MCP_TRUSTED_PROXY_CIDRS_CSV` to the direct proxy peers as exact `/32`
or `/128` entries. The server rejects every TCP peer outside that list before
metadata, health, or MCP authentication handling; forwarded headers cannot add
trusted peers.

The HTTP connector requires the explicit
`EDITORIAL_MCP_TENANCY_MODE=single-tenant` declaration. Editorial approvals,
drafts, and publisher credentials are not tenant-keyed, so startup rejects a
missing or pooled mode. A pooled connector requires a DDD change that binds a
validated tenant claim through every session, port, query, mutation, index, and
publisher credential; session-key changes alone are insufficient.

Configure the authorization server to issue an audience-bound token and these
scopes:

- `daily-ev:editorial:read`
- `daily-ev:editorial:review`
- `daily-ev:x:publish`

Remote review and publication actors are derived from the validated OAuth
`sub`; form-entered labels are not authoritative. Register the callback URL
shown by Grok with the authorization server, then add the public `/mcp` URL at
`grok.com/connectors`. Do not expose the local port through an unauthenticated
quick tunnel.

The HTTP adapter requires full stateful Streamable HTTP. The client first sends
`initialize`, receives `mcp-session-id`, sends the initialized notification,
and includes that session ID on every later POST, GET/SSE, and DELETE request.
The server binds a session to the validated OAuth client ID, subject,
initialization-token expiry, and initialization scope ceiling. A refreshed token
may narrow a request but cannot raise that ceiling or extend the session beyond
the original token expiry; re-initialization is required. The defaults cap the
process at 100 active sessions, four sessions per principal, eight concurrent
short requests per session, and sixteen per principal. One standalone GET/SSE
stream is tracked separately per session. Sessions expire after 15 minutes idle
or four hours absolute lifetime, and cleanup runs every 30 seconds. Expired
sessions are reclaimed before admission. At
global capacity a new initialization receives `503`; it never displaces another
principal's live session, including when the new initialization later fails.
Session initialization is limited to ten attempts per principal per minute,
followed by a five-minute block. Post-initialization requests are limited to 120
per principal per minute, followed by a one-minute block. Session admission
denials emit bounded categorical security events without bearer, session, or
principal identifiers. Unknown, expired, missing, malformed, or cross-identity
session IDs fail closed. The unauthenticated health response is non-cacheable and
contains only `{ "status": "ok" }`. Multi-replica deployment requires sticky
routing or shared session ownership; the in-process registry is a singleton
runtime boundary, not a distributed session store.

The session ID is routing state, not a response capability. Every Sampling or
form-elicitation request sent to the client is additionally bound to the
principal, scope set, and authorization expiry of the tool request that created
it. A narrower token on the same session cannot answer, cancel, or send progress
for that privileged request; unknown, expired, mismatched, and replayed response
IDs fail closed before SDK dispatch. Bearer and malformed-transport denials use
categorical audit fields only—never tokens, subjects, session IDs, form values,
or draft content. JSON-RPC batch POSTs are rejected: admission, rate, and
in-flight accounting are deliberately one message per HTTP request, preventing
one leased request from fanning out into concurrent tools or model calls.

Lifecycle controls are configurable with
`EDITORIAL_MCP_MAX_ACTIVE_SESSIONS`,
`EDITORIAL_MCP_MAX_SESSIONS_PER_PRINCIPAL`,
`EDITORIAL_MCP_MAX_IN_FLIGHT_REQUESTS_PER_SESSION`,
`EDITORIAL_MCP_MAX_IN_FLIGHT_REQUESTS_PER_PRINCIPAL`,
`EDITORIAL_MCP_SESSION_IDLE_TTL_SECONDS`,
`EDITORIAL_MCP_SESSION_ABSOLUTE_TTL_SECONDS`,
`EDITORIAL_MCP_SESSION_CLEANUP_INTERVAL_SECONDS`,
`EDITORIAL_MCP_INITIALIZE_RATE_LIMIT_WINDOW_SECONDS`,
`EDITORIAL_MCP_INITIALIZE_RATE_LIMIT_MAX_REQUESTS`,
`EDITORIAL_MCP_INITIALIZE_RATE_LIMIT_BLOCK_SECONDS`,
`EDITORIAL_MCP_POST_INIT_RATE_LIMIT_WINDOW_SECONDS`,
`EDITORIAL_MCP_POST_INIT_RATE_LIMIT_MAX_REQUESTS`, and
`EDITORIAL_MCP_POST_INIT_RATE_LIMIT_BLOCK_SECONDS`. Invalid relationships such
as an idle lifetime above the absolute lifetime fail startup.

`enableJsonResponse` is explicitly false. Do not switch this workflow to
stateless or JSON-only transport: client-controlled Sampling, form elicitation,
Roots requests, live logging, and progress need session-coordinated
server-to-client communication. Deployment behind multiple replicas therefore
requires session affinity or a separately designed shared session/event store.
Sampling and form-elicitation requests carry the originating JSON-RPC request
ID so the SDK routes them over the corresponding POST response stream, never a
narrower standalone SSE channel.

Tesla's in-vehicle Grok beta does not currently document custom MCP connector
execution. Use the Grok web/mobile client for this connector until Tesla/xAI
document that vehicle capability.

## Security Boundary

- Local STDIO is the default; Streamable HTTP is an explicit separate process.
- Editorial Streamable HTTP is explicitly single-tenant and refuses pooled mode.
- Streamable HTTP is stateful, SSE-enabled, OAuth-identity-bound, lifetime- and
  quota-bounded in process; stateless and JSON-only modes are forbidden.
- Roots are deny-by-default and do not create filesystem access for the
  MongoDB-backed editorial tools.
- Codex write-tool approval remains enabled.
- Draft preparation fails before candidate processing if the client does not
  advertise MCP Sampling.
- Logging and progress notifications contain only fixed stage text and bounded
  numeric counters; generated/source text, IDs, errors, credentials, and human
  confirmation values are excluded.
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
