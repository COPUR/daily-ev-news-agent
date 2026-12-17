export const SELF_OPTIMISATION_OPENAPI_CONTRACT = {
  openapi: "3.1.0",
  info: {
    title: "Daily EV News Self-Optimisation Loop API",
    version: "1.0.0",
    description:
      "Contract-first API for A/B experiments (topics, titles, thumbnails, posting_time) and reversible trend weight & prompt version feedback.",
  },
  paths: {
    "/self-optimisation/experiments": {
      post: {
        operationId: "createOptimisationExperiment",
        summary: "Idempotently create an A/B experiment over topics, titles, thumbnails, or posting_time.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["idempotencyKey", "experimentId", "dimension", "hypothesis", "controlVariant", "treatmentVariant"],
                properties: {
                  idempotencyKey: { type: "string", minLength: 1 },
                  experimentId: { type: "string", minLength: 1 },
                  dimension: { enum: ["topics", "titles", "thumbnails", "posting_time"] },
                  hypothesis: { type: "string", minLength: 1 },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Experiment created or deduplicated" },
          "400": { description: "Invalid experiment specification" },
          "503": { description: "Self-optimisation feature flag disabled" },
        },
      },
    },
    "/self-optimisation/experiments/{experimentId}/assign": {
      post: {
        operationId: "assignExperimentSubject",
        summary: "Deterministically assign a subject to control or treatment and emit experiment.assigned.v1.",
        responses: {
          "200": { description: "Variant assignment receipt" },
          "404": { description: "Experiment not found" },
        },
      },
    },
    "/self-optimisation/experiments/{experimentId}/conclude": {
      post: {
        operationId: "concludeOptimisationExperiment",
        summary: "Conclude experiment, emit experiment.concluded.v1, and apply reversible trend/prompt tuning version.",
        responses: {
          "200": { description: "Concluded experiment and applied tuning version" },
          "400": { description: "Invalid winner or metrics" },
          "404": { description: "Experiment not found" },
        },
      },
    },
    "/self-optimisation/tuning/rollback": {
      post: {
        operationId: "rollbackOptimisationTuning",
        summary: "Restore a prior recorded trend-weight & prompt-template version.",
        responses: {
          "200": { description: "Rolled-back tuning snapshot" },
          "404": { description: "Target tuning version not found" },
        },
      },
    },
  },
} as const;

export const SELF_OPTIMISATION_ASYNCAPI_CONTRACT = {
  asyncapi: "3.0.0",
  info: {
    title: "Daily EV News Self-Optimisation Outbox Events",
    version: "1.0.0",
  },
  channels: {
    "experiment.assigned.v1": {
      address: "experiment.assigned.v1",
      description: "CloudEvents 1.0 outbox event emitted once per idempotent experiment assignment.",
      headers: {
        type: "object",
        required: ["ce_specversion", "ce_id", "ce_source", "ce_type", "ce_subject", "ce_time", "ce_datacontenttype"],
        properties: {
          ce_specversion: { const: "1.0" },
          ce_source: { const: "daily-ev-news-agent/self-optimisation" },
          ce_type: { const: "experiment.assigned.v1" },
        },
      },
    },
    "experiment.concluded.v1": {
      address: "experiment.concluded.v1",
      description: "CloudEvents 1.0 outbox event emitted once per concluded A/B experiment.",
      headers: {
        type: "object",
        required: ["ce_specversion", "ce_id", "ce_source", "ce_type", "ce_subject", "ce_time", "ce_datacontenttype"],
        properties: {
          ce_specversion: { const: "1.0" },
          ce_source: { const: "daily-ev-news-agent/self-optimisation" },
          ce_type: { const: "experiment.concluded.v1" },
        },
      },
    },
  },
} as const;
