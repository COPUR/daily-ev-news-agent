# Data Journey

![Dynamic pipeline](diagrams/rendered/C4DynamicPipeline.svg)

1. Source commands validate URLs, schedules, signal policy, and secret
   classification before writing one `sources` document.
2. Ingestion stores each external record in `raw_items` with an indexed
   `sourceId`; untrusted payloads remain boundary data.
3. Content services normalize and enrich `articles`, retaining indexed source and
   raw-item references while embedding only bounded article-owned values.
4. Deduplication persists cluster identity and audit evidence, then conditionally
   updates article cluster/status references.
5. Publishing ranks primary articles and writes one `daily_posts` aggregate with
   ordered article references.
6. Newsletter commands preserve the article identity graph and explicit human
   approval state in `newsletter_documents`.
7. Per-news publication reserves a unique `posted_news` dedupe key before the X
   side effect and records `posted`, `failed`, or `uncertain` afterward.
8. Invariant-critical multi-document changes append `event_outbox` records in the
   same MongoDB transaction. Dispatchers claim committed records and deliver
   them at least once.
9. Redis and Elasticsearch receive versioned derived views. Their loss cannot
   remove or change authoritative information.

Read projections use indexed `$lookup` only when a bounded view needs fields from
another authority collection. The reconciliation command checks 12 critical
reference edges and fails on any orphan.
