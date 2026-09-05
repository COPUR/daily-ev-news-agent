# ADR-0011: Lease-Guarded News Source Workers

- Status: Accepted
- Date: 2026-08-06
- Scope: ingestion, scheduler, and Kubernetes egress

## Context

The MongoDB migration removed the historical source seed from the active
runtime, leaving local environments with dummy sources only. Ingestion also ran
as part of the daily publishing pipeline, so sources could not be polled at a
useful cadence. Running the same scheduler in multiple replicas would execute
duplicate work, and periodic feed polling could persist duplicate raw items.

Scraper traffic is untrusted. A source URL, redirect, DNS response, discovered
feed URL, or browser subrequest can otherwise reach private infrastructure.
Robots rules also need host-level caching and user-agent-specific evaluation to
avoid repeated requests and incorrect access decisions.

## Decision

1. Maintain a versioned, validated catalog of RSS and scrape sources in the
   application layer. Synchronization is idempotent and preserves operator-set
   `enabled` values and polling state for existing sources.
2. Run due sources through a bounded-concurrency worker pool. Keep source result
   summaries deterministic by retaining catalog order.
3. Schedule an ingestion-only cycle every 15 minutes. The cycle ingests,
   normalizes, enriches, and deduplicates but does not publish newsletters.
4. Guard each scheduled cycle with a MongoDB runtime lease so horizontally
   scaled API replicas do not run the same polling cycle concurrently.
5. Persist raw records atomically with an upsert identity based on source plus
   external ID, or source plus normalized URL. Emit an ingestion event only
   when a raw record is newly inserted.
6. Route RSS, HTML, redirects, discovered feeds, and Playwright subrequests
   through the public HTTP policy. Resolve and pin DNS, reject private and
   reserved ranges, limit redirects and response size, and evaluate cached
   user-agent-specific robots rules before fetching content. Chromium itself
   has deny-all egress through a loopback rejection proxy and disabled direct
   DNS/UDP paths; intercepted HTTP(S) requests are fulfilled only by the pinned
   Node client. Each render has request-count, aggregate-byte, per-response,
   concurrency, and timeout bounds. Every document navigation, including each
   browser-followed redirect, is authorized against robots policy before its
   transport opens, and upstream requests always use the configured fixed
   `USER_AGENT`.
7. Apply Kubernetes egress policy as defense in depth: scraper workloads may
   use public ports 80 and 443 but private and reserved CIDRs remain excluded.
8. Persist source attempt state independently from successful fetch cadence.
   Failed attempts use exponential backoff starting at 15 minutes and capped by
   the source polling interval; successful attempts reset the failure counter.
9. Fetch each scrape list page once. Reuse that validated response body for the
   configured selector, selector fallbacks, and RSS discovery. A WAF or HTTP
   block short-circuits those fallbacks rather than issuing duplicate requests.
10. Treat source-level connector errors as a `partial` pipeline result while
    reserving `failed` for a run-level exception. Source health is calculated
    per run, not per log line, so one failed attempt cannot also count as a
    success.
11. Skip normalization, enrichment, and deduplication when the current cycle
    inserted no new raw records. Each skipped stage emits a structured
    `no_new_raw_items` reason for operations and dashboard diagnostics.

## Consequences

- Adding or updating a source requires a reviewed catalog revision rather than
  an ad-hoc database mutation.
- Existing source enablement remains an operator decision; catalog startup sync
  does not silently reactivate a disabled source.
- Kafka, Redis, or newsletter publishing availability is not on the critical
  path for storing fetched raw news.
- The source pool scales within a replica, while the MongoDB lease limits each
  scheduled cycle to one replica. Per-source distributed claims can be added if
  future throughput requires multiple replicas to share one cycle.
- JavaScript browser rendering remains more expensive than HTTP retrieval and
  is used only as an explicit source retrieval mode.
- A persistently blocked source no longer generates traffic every scheduler
  tick. Its next retry remains observable through `nextAttemptAt`,
  `consecutiveFailures`, and `lastAttemptOutcome` in source APIs.
- `GET /sources/health` defaults to enabled sources in a bounded 24-hour
  window. Operators can use `includeDisabled=true` and `sinceHours` for an
  explicit historical investigation.
- Lease TTL is longer than the expected cycle duration. A future heartbeat or
  per-source claim protocol is required before allowing cycles longer than that
  bound.
