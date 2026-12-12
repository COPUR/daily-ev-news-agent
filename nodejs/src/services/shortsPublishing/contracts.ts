export const SHORTS_PUBLISHING_OPENAPI_CONTRACT = {
  openapi: "3.1.0",
  info: {
    title: "Daily EV News Shorts Publishing API",
    version: "1.0.0",
    description: "Contract-first API for packaging vertical 9:16 Shorts and dispatching via per-platform ports behind the HITL approval gate and dry-run default.",
  },
  paths: {
    "/media-pipeline/shorts/publish": {
      post: {
        operationId: "publishVerticalShort",
        summary: "Validate vertical 9:16 Short and dispatch to YouTube Shorts, Instagram Reels, TikTok, and X (dry-run default).",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["idempotencyKey", "short", "approval"],
                properties: {
                  idempotencyKey: { type: "string", minLength: 1 },
                  platforms: {
                    type: "array",
                    items: { enum: ["youtube_shorts", "instagram_reels", "tiktok", "x"] },
                  },
                  requestedMode: { enum: ["dry-run", "live"] },
                  short: {
                    type: "object",
                    required: ["shortId", "articleId", "sourceUrl", "mediaPath", "aspectRatio", "width", "height", "durationSeconds", "hook", "captions", "hashtags"],
                  },
                  approval: {
                    type: "object",
                    required: ["status", "approvedBy", "approvedAt", "confirmationPhrase"],
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Dry-run receipts or live publish results with CloudEvents outbox reference" },
          "400": { description: "Invalid vertical short package or DLP violation" },
          "403": { description: "Human approval missing or live channel mode disabled" },
        },
      },
    },
  },
} as const;

export const SHORTS_PUBLISHING_ASYNCAPI_CONTRACT = {
  asyncapi: "3.0.0",
  info: {
    title: "Daily EV News Shorts Outbox Events",
    version: "1.0.0",
  },
  channels: {
    "den.shorts.dispatched.v1": {
      address: "den.shorts.dispatched.v1",
      description: "CloudEvents 1.0 outbox event emitted once per idempotent Shorts publish dispatch.",
      headers: {
        type: "object",
        required: ["ce_specversion", "ce_id", "ce_source", "ce_type", "ce_subject", "ce_time", "ce_datacontenttype"],
        properties: {
          ce_specversion: { const: "1.0" },
          ce_source: { const: "daily-ev-news-agent/shorts-publishing" },
          ce_type: { const: "den.shorts.dispatched.v1" },
        },
      },
    },
  },
} as const;
