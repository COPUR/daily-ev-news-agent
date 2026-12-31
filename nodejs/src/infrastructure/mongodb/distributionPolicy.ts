export type MongoShardKeyDirection = 1 | -1 | "hashed";

export type MongoShardCandidate = {
  collection: string;
  proposedKey: ReadonlyArray<readonly [string, MongoShardKeyDirection]>;
  targetedQueryShapes: readonly string[];
  scatterGatherRisks: readonly string[];
  blockers: readonly string[];
};

export type MongoCollectionGroup = {
  id: string;
  decision: "unsharded" | "retention-first" | "deferred-candidate";
  collections: readonly string[];
  reason: string;
};

/**
 * Distribution policy is deliberately separate from the domain model. Sharding
 * is an infrastructure decision and must not leak a routing key into domain
 * entities until production query sampling proves that key is useful.
 */
export const mongoDistributionPolicy = {
  version: "2026-08-08",
  deploymentTarget: "replica-set" as const,
  shardingDecision: "deferred" as const,
  rationale:
    "The migrated workload is small, critical plans are indexed, and no measured capacity or latency bottleneck justifies mongos/config-server complexity.",
  activationGates: [
    {
      id: "single-shard-capacity",
      metric: "primary data plus index bytes / provisioned storage bytes",
      threshold: ">= 70% sustained for 14 days after retention and archival are applied",
      evidence: "collStats/dbStats trend and capacity forecast",
    },
    {
      id: "working-set-pressure",
      metric: "p95 read latency and cache eviction pressure",
      threshold: "SLO breach sustained for 7 days after index/query tuning and vertical scaling",
      evidence: "production profiler/query-stats and WiredTiger cache metrics",
    },
    {
      id: "write-throughput",
      metric: "p95 write latency, replication lag, and primary CPU",
      threshold: "SLO breach sustained for 7 days after batching, retention, and vertical scaling",
      evidence: "production write metrics and load-test reproduction",
    },
    {
      id: "shard-key-quality",
      metric: "candidate cardinality, frequency, monotonicity, and read/write distribution",
      threshold: "MongoDB analyzeShardKey/query sampling shows balanced writes and targeted dominant queries",
      evidence: "saved analyzeShardKey output from production-like traffic",
    },
  ],
  groups: [
    {
      id: "bounded-global-authorities",
      decision: "unsharded",
      collections: [
        "sources",
        "daily_posts",
        "pipeline_runs",
        "pipeline_operation_commands",
        "internal_auth_tokens",
        "internal_auth_attempt_states",
        "internal_auth_passkeys",
        "internal_auth_passkey_challenges",
        "runtime_secrets",
        "x_oauth_attempts",
        "x_oauth_connections",
        "newsletter_documents",
        "catalog_vendors",
        "catalog_categories",
        "catalog_warehouses",
        "catalog_migration_runs",
        "runtime_leases",
        "event_consumer_offsets",
        "cpo_source_configs",
        "cpo_registry",
        "data_migration_runs",
        "channel_configs",
        "vault_credentials",
        "oauth_pkce_attempts",
        "social_connections",
        "vault_token_versions",
        "vault_secret_envelopes",
      ],
      reason: "Small reference, coordination, security, or migration authorities benefit from single-copy consistency and do not need horizontal partitioning.",
    },
    {
      id: "retention-before-distribution",
      decision: "retention-first",
      collections: [
        "dedup_runs",
        "pipeline_logs",
        "pipeline_operation_audit",
        "scraper_improvement_proposals",
        "ai_harness_runs",
        "local_llm_prompt_runs",
        "local_llm_chat_sessions",
        "event_dead_letters",
        "event_replay_audit",
        "event_dispatch_runs",
        "event_consumer_inbox",
        "event_consumer_audit",
        "channel_mode_audit",
        "vault_audit_logs",
        "shorts_publish_receipts",
      ],
      reason: "These audit/operational histories must use bounded retention or archival before sharding is considered.",
    },
    {
      id: "content-scale-candidates",
      decision: "deferred-candidate",
      collections: ["raw_items", "articles", "dedup_clusters", "posted_news"],
      reason: "Content can grow, but feed, deduplication, publishing, and transactional-outbox paths do not yet share one proven routing key.",
    },
    {
      id: "catalog-scale-candidates",
      decision: "deferred-candidate",
      collections: ["catalog_products", "catalog_import_jobs", "catalog_outbox_events"],
      reason: "vendorCode is promising for products/imports, but outbox routing and global identifier uniqueness require a coordinated redesign first.",
    },
    {
      id: "eventing-scale-candidates",
      decision: "deferred-candidate",
      collections: ["event_outbox"],
      reason: "Aggregate routing conflicts with the global due-event dequeue query; sharding now would turn the hottest claim path into scatter-gather.",
    },
    {
      id: "cpo-scale-candidates",
      decision: "deferred-candidate",
      collections: [
        "cpo_pricing_snapshots",
        "cpo_pricing_products",
        "cpo_pricing_lines",
        "cpo_policy_snapshots",
        "cpo_policy_clauses",
        "cpo_review_events",
        "cpo_price_comparisons",
        "cpo_comparison_lines",
        "cpo_notifications",
      ],
      reason: "cpoKey targets domain reads, but its production distribution and global identifier constraints must be measured before approval.",
    },
  ] satisfies readonly MongoCollectionGroup[],
  candidates: [
    {
      collection: "raw_items",
      proposedKey: [["sourceId", 1], ["_id", 1]],
      targetedQueryShapes: ["sourceId + publishedAt", "sourceId + externalId"],
      scatterGatherRisks: ["runId pipeline-stage reads"],
      blockers: ["No sampled production distribution", "Pipeline transaction also writes globally routed outbox state"],
    },
    {
      collection: "articles",
      proposedKey: [["sourceId", 1], ["_id", 1]],
      targetedQueryShapes: ["sourceId + publishedAt"],
      scatterGatherRisks: ["global status + publishedAt feed", "cluster/member deduplication reads"],
      blockers: ["Unique rawItemId index does not have the proposed shard-key prefix", "Dominant global feed would broadcast"],
    },
    {
      collection: "dedup_clusters",
      proposedKey: [["primaryArticleId", "hashed"]],
      targetedQueryShapes: ["primaryArticleId equality"],
      scatterGatherRisks: ["runId history", "memberArticleIds reverse lookup"],
      blockers: ["No stable source/tenant routing field", "Article-to-cluster transactions need a co-location strategy"],
    },
    {
      collection: "posted_news",
      proposedKey: [["articleId", "hashed"]],
      targetedQueryShapes: ["articleId publication history"],
      scatterGatherRisks: ["global status + createdAt history"],
      blockers: ["Unique id, dedupeKey, and xPostId indexes need a cross-shard strategy"],
    },
    {
      collection: "catalog_products",
      proposedKey: [["vendorCode", 1], ["id", 1]],
      targetedQueryShapes: ["vendorCode + sku", "vendorCode + priceCents"],
      scatterGatherRisks: ["categoryCode catalog browse", "cross-vendor category migrations"],
      blockers: ["Unique id index does not have the proposed shard-key prefix", "Migration coordinator needs an explicit cross-shard transaction budget"],
    },
    {
      collection: "catalog_import_jobs",
      proposedKey: [["vendorCode", 1], ["id", 1]],
      targetedQueryShapes: ["vendorCode + idempotencyKey", "vendorCode + sourceSha256"],
      scatterGatherRisks: ["global status queue"],
      blockers: ["Unique id index does not have the proposed shard-key prefix"],
    },
    {
      collection: "catalog_outbox_events",
      proposedKey: [["aggregateId", "hashed"]],
      targetedQueryShapes: ["aggregateId + aggregateVersion"],
      scatterGatherRisks: ["global projection/broker due-event claims"],
      blockers: ["Global claim indexes do not include the proposed shard key", "Unique event and delivery identifiers need a cross-shard strategy"],
    },
    {
      collection: "event_outbox",
      proposedKey: [["aggregateId", "hashed"]],
      targetedQueryShapes: ["aggregateId + version"],
      scatterGatherRisks: ["status + nextAttemptAt due-event claim"],
      blockers: ["The worker claim path would broadcast", "Global eventId and topic/idempotency uniqueness need a cross-shard strategy"],
    },
    ...[
      "cpo_pricing_snapshots",
      "cpo_pricing_products",
      "cpo_pricing_lines",
      "cpo_policy_snapshots",
      "cpo_policy_clauses",
      "cpo_review_events",
      "cpo_price_comparisons",
      "cpo_comparison_lines",
      "cpo_notifications",
    ].map((collection) => ({
      collection,
      proposedKey: [["cpoKey", 1], ["id", 1]] as const,
      targetedQueryShapes: ["cpoKey-scoped CPO history and comparison reads"],
      scatterGatherRisks: ["identifier-only reference lookups"],
      blockers: ["Unique id index does not have the proposed shard-key prefix", "analyzeShardKey evidence is not available"],
    })),
  ] satisfies readonly MongoShardCandidate[],
} as const;
