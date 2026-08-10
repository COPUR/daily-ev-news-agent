# ADR-0013: Tool-Free Agentive Scraper Advisor

- Status: Accepted
- Date: 2026-08-08
- Scope: ingestion diagnostics and local Qwen inference

## Context

The deterministic scraper already owns URL validation, SSRF prevention,
robots policy, selector fallbacks, RSS discovery, response limits, retry
backoff, and source configuration. Repeated blocked or failed sources still
require an operator to correlate warnings and choose the next investigation.

Giving a model browser, HTTP, source-mutation, filesystem, shell, Kubernetes,
broker, or publishing capabilities would turn untrusted page evidence into an
execution path and violate the repository's AI authority boundary.

## Decision

Add a bounded scraper diagnostics advisor behind an optional ingestion port.
It is agentive only in the narrow sense that it interprets deterministic run
evidence and recommends one allowlisted next action. It is not an autonomous
execution principal.

1. Invoke the advisor only for `scrape` sources that have connector errors and
   meet `SCRAPER_ADVISOR_MIN_FAILURES`.
2. Limit model fan-out with `SCRAPER_ADVISOR_MAX_PER_RUN`; serialize local
   Ollama calls in-process.
3. Derive issue codes deterministically before inference. Model output cannot
   add evidence codes.
4. Send only bounded diagnostics and a safe config snapshot. Strip URL query
   and fragment data, redact token/JWT/blob literals, and never send HTML.
5. Execute through `llmGateway.executeTask` with task
   `scraper.diagnostics.v1`, `toolMode=none`, JSON output, `thinking=false`, a
   bounded token budget, and a bounded timeout.
6. Accept only an allowlisted recommendation action, bounded diagnosis,
   clamped confidence, provider/model identity, duration, and deterministic
   issue codes.
7. Store advisory evidence only in pipeline source summary and logs. Never
   merge model output into source configuration.
8. Keep ingestion fail-open when inference is disabled, unavailable, times
   out, or returns invalid output. Connector errors and backoff remain
   deterministic.
9. Require an operator to inspect evidence, edit the source, run Test Scrape,
   and save the configuration. Existing authorization and audit boundaries
   remain authoritative.
10. Use `SCRAPER_ADVISOR_ENABLED=false` as the deterministic kill switch. The
    Kubernetes base keeps it disabled; only the local Sentinel overlay enables
    it for the configured local Qwen model.
11. Preserve source intent. A blocked endpoint may be quarantined by backoff,
    but the source definition is not deleted or automatically disabled.
12. Permit a fixed operator-approved VPN or static proxy only as a
    non-executable `review_access` recommendation. It requires written
    authorization, auditable egress ownership, publisher-terms review,
    unchanged authentication/robots/rate-limit semantics, and separate
    network-security approval. Residential proxies, proxy/IP rotation,
    CAPTCHA bypass, identity spoofing, and access-control circumvention remain
    prohibited. The advisor deterministically converts `disable_source` into
    an approved-channel review.
13. Let the scrape connector try only operator-configured `rssFallbackUrls`.
    Each candidate is bounded, robots-checked, fetched through the secure HTTP
    client, and attempted once per source run. Discovery does not authorize a
    cross-domain fallback automatically.

## Capability Matrix

| Capability | Advisor authority | Enforcement |
|---|---|---|
| Read run diagnostics | Bounded warnings, errors, counters, safe config fields | Ingestion port input and redaction |
| Recommend next action | One allowlisted action plus diagnosis | Strict parser and enum fallback |
| Preserve blocked source intent | Required | Deterministic continuity projection and source backoff |
| Use approved alternative feed | Configured HTTPS RSS only | `rssFallbackUrls`, robots policy, secure HTTP client, bounded attempts |
| Fixed authorized VPN/static proxy review | Non-executable recommendation only | `review_access`, high risk, HITL and network-security approval; no proxy tool/config |
| Rotation/CAPTCHA/access-control bypass | Denied | Prompt policy, governance clause, no proxy tool/config |
| Fetch URLs or render pages | Denied | No HTTP/browser tool or port |
| Change source configuration | Denied | Config persistence port is not exposed |
| Write long-term memory | Denied | No memory store; run evidence only |
| Publish events or news | Denied | No broker/publishing port |
| Access secrets/files/shell/Kubernetes | Denied | Tool-free gateway policy |
| Continue after model failure | Required | Fail-open deterministic ingestion |
| Human approval | Required for every operational change | Existing source UI/API and Test Scrape |

## Consequences

- Positive: recurring failures gain concise, model-assisted triage without
  weakening SSRF, robots, config, or publishing controls.
- Positive: provider outages cannot stop source ingestion or alter retry state.
- Positive: blocked sources can recover through an explicit official or
  contractually approved feed without repeatedly stressing the blocked page.
- Positive: advisory calls and outcomes are visible in existing pipeline run
  evidence without introducing a new persistence authority.
- Tradeoff: recommendations are intentionally non-executable and require
  operator review.
- Tradeoff: in-process serialization is per replica. The lease and per-run
  budget bound the current local deployment; a shared inference admission
  controller is required before horizontally scaling advisory calls.
- Deferred: autonomous selector repair, browser tools, persistent agent memory,
  and automatic source mutation require a separate approved ADR, stronger
  sandboxing, workload identity, authorization, and incident controls.

## Related Decisions

- ADR-0003: Ingestion Application Boundary and Connector Ports
- ADR-0007: Provider-Agnostic LLM Gateway and Policy Enforcement
- ADR-0011: Lease-Guarded News Source Workers
