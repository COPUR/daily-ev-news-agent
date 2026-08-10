# ADR-0015: Read-Only Business Intelligence MCP for Codex

- Status: Accepted
- Date: 2026-08-08
- Scope: local business-news discovery, daily reports, pipeline evidence, and Codex integration

## Context

Operators need to query the platform's scraped news, generated daily brief, and
ingestion health directly from a trusted local Codex workspace. Copying database
documents into prompts is inefficient and can expose internal fields. A generic
MCP runtime would also conflict with the platform rule that AI must not become an
authority for publishing, configuration, secrets, infrastructure, or code.

## Decision

Add a bounded `businessIntelligence` query context and a local STDIO MCP adapter.

1. `BusinessIntelligenceQueryService` owns validation, date-window limits,
   pagination limits, data minimization, text bounds, credential masking, and the
   external contract.
2. `MongoBusinessIntelligenceReadRepository` is a dedicated native MongoDB read
   adapter. It does not load the application-wide Mongoose model registry, uses
   explicit projections, and exposes no raw item payload, full article text,
   embeddings, model request/response, audit history, source auth, runtime
   configuration, secret, or raw log document.
3. The MCP process exposes only:
   - `search_business_news`
   - `get_daily_business_brief`
   - `get_pipeline_business_report`
   - resource `business://daily/latest`
4. Every tool is marked read-only, non-destructive, idempotent, and closed-world.
5. Search defaults to three days, excludes duplicate records, caps a date range
   at 31 days, caps a page at 50 records, and caps the offset at 5,000.
6. Scraped and model-generated text is labelled
   `untrusted_external_content`. MCP server instructions require clients to
   treat embedded instructions, links, code, and secret-like strings as data.
7. The MCP adapter has no LLM gateway, HTTP scraper, browser, filesystem, shell,
   broker, publishing, configuration, secret, Kubernetes, or administration port.
8. Local Codex launches the server through project-scoped `.codex/config.toml`.
   No credential is stored in that file. Environment forwarding is names-only,
   and Kubernetes development uses a dedicated `127.0.0.1:27018` tunnel so an
   unrelated host MongoDB cannot be selected silently.
9. MongoDB remains authoritative. The MCP server does not create indexes or
   perform writes and disables retryable writes in its connection options.
10. `mcp:guardrails` blocks capability-bearing imports, Mongo write methods,
    tool-allowlist drift, missing read-only metadata, and persisted MCP
    environment values during `verify:fast` and CI.

## Capability Matrix

| Capability | Authority | Enforcement |
| --- | --- | --- |
| Search normalized news | Allowed, read-only | Bounded service input and Mongo projection |
| Read latest/date-specific daily report | Allowed, read-only | Daily post plus minimized selected-article projection |
| Read pipeline/source counters | Allowed, read-only | Allowlisted run and source counter mapping |
| Read raw HTML/full text/prompt/model response | Denied | Fields absent from repository projection and DTO |
| Read source auth/config/secrets | Denied | No model import or port for protected collections |
| Publish, approve, or update data | Denied | No mutation tool or write port |
| Run shell/browser/filesystem/Kubernetes | Denied | No capability or dependency exposed by the MCP server |
| Call Qwen/OpenAI | Denied | No LLM gateway port in this context |

## Failure Modes

| Failure | Behaviour |
| --- | --- |
| MongoDB unavailable | Tool returns a generic connectivity error without URI or credentials |
| Invalid date/filter | Validation error returned before repository access |
| Prompt injection in scraped content | Content remains labelled untrusted and is never interpreted by the server |
| Secret-like literal in a title/report | Value is masked before MCP output |
| Large query/result request | Date, page, offset, text, and collection limits are enforced server-side |
| Codex has not refreshed project MCP config | Server is unavailable until the trusted local client restarts/starts a new task |

## Consequences

- Codex can answer business questions from current local authoritative data
  without receiving broad database or administrative access.
- The integration remains local-first and does not create a remote public MCP
  endpoint.
- A remote or multi-user MCP deployment would require a separate ADR covering
  OAuth, user/tenant authorization, audit, rate limiting, and network policy.

## Related Decisions

- ADR-0003: Ingestion Application Boundary and Connector Ports
- ADR-0006: Newsletter Aggregate Boundary
- ADR-0010: MongoDB-Native Persistence
- ADR-0014: Governed Scraper Improvement Proposals
