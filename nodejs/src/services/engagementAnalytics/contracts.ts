export const ENGAGEMENT_ANALYTICS_OPENAPI_CONTRACT = {
  openapi: "3.1.0",
  info: {
    title: "Daily EV News Engagement & Growth Analytics API",
    version: "1.0.0",
    description:
      "Contract-first API for rate-limited official social engagement ingestion and cohort/growth KPI summaries.",
  },
  paths: {
    "/engagement/ingest": {
      post: {
        operationId: "ingestEngagementMetrics",
        summary:
          "Idempotently ingest per-platform metrics across x, youtube, tiktok, instagram behind Redis rate-limit buckets.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["idempotencyKey", "windowStart", "windowEnd"],
                properties: {
                  idempotencyKey: { type: "string", minLength: 1 },
                  platforms: {
                    type: "array",
                    items: { enum: ["x", "youtube", "tiktok", "instagram"] },
                  },
                  windowStart: { type: "string", format: "date-time" },
                  windowEnd: { type: "string", format: "date-time" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Engagement metrics ingested and aggregated with CloudEvents outbox record" },
          "400": { description: "Invalid ingestion window or metric payload" },
          "429": { description: "Per-platform Redis rate-limit bucket exhausted" },
        },
      },
    },
    "/engagement/dashboard": {
      get: {
        operationId: "getEngagementDashboard",
        summary: "Retrieve aggregated per-platform growth KPIs and weekly cohorts.",
        responses: {
          "200": { description: "Aggregated EngagementDashboardSummary" },
        },
      },
    },
  },
} as const;

export const ENGAGEMENT_ANALYTICS_ASYNCAPI_CONTRACT = {
  asyncapi: "3.0.0",
  info: {
    title: "Daily EV News Engagement Outbox Events",
    version: "1.0.0",
  },
  channels: {
    "engagement.metrics.ingested.v1": {
      address: "engagement.metrics.ingested.v1",
      description: "CloudEvents 1.0 outbox event emitted once per idempotent engagement metrics ingestion run.",
      headers: {
        type: "object",
        required: ["ce_specversion", "ce_id", "ce_source", "ce_type", "ce_subject", "ce_time", "ce_datacontenttype"],
        properties: {
          ce_specversion: { const: "1.0" },
          ce_source: { const: "daily-ev-news-agent/engagement-analytics" },
          ce_type: { const: "engagement.metrics.ingested.v1" },
        },
      },
    },
  },
} as const;
