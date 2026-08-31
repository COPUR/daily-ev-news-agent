import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import {
  createMetricsRouter,
  observePipelineRun,
  observePipelineStage,
  observeHttpRequest,
  renderMetrics,
} from "../src/infrastructure/observability/metrics.js";
import {
  observeMongoCommand,
  observeMongoPoolCheckoutFailure,
  observeMongoTransaction,
  setDeadLetterTelemetry,
  setMongoPoolTelemetry,
  setMongoReplication,
  setMongoWorkingSetUsage,
  setOutboxTelemetry,
  setReliabilityCollectorStatus,
} from "../src/infrastructure/observability/reliabilityMetrics.js";

describe("Prometheus HTTP observability", () => {
  it("records bounded route templates without article identifiers", async () => {
    const app = express();
    app.use(observeHttpRequest);
    app.use(createMetricsRouter());
    app.get("/articles/:articleId", (_request, reply) => reply.status(202).json({ ok: true }));

    const articleId = "6a74b130fb36aed5ed0c8133";
    await request(app).get(`/articles/${articleId}`).expect(202);

    const metrics = await renderMetrics();
    expect(metrics).toContain('daily_ev_news_http_requests_total{method="GET",route="/articles/:articleId",status_code="202",service="daily-ev-news-agent"}');
    expect(metrics).not.toContain(articleId);
  });

  it("collapses unmatched paths and serves the Prometheus content type", async () => {
    const app = express();
    app.use(observeHttpRequest);
    app.use(createMetricsRouter());

    await request(app).get("/attacker-controlled-cardinality-value").expect(404);
    const response = await request(app).get("/metrics").expect(200);

    expect(response.headers["content-type"]).toContain("text/plain");
    expect(response.text).toContain('route="unmatched"');
    expect(response.text).not.toContain("attacker-controlled-cardinality-value");
  });

  it("does not count either public metrics endpoint", async () => {
    const app = express();
    app.use(observeHttpRequest);
    const metricsRouter = createMetricsRouter();
    app.use(metricsRouter);
    app.use("/api", metricsRouter);

    await request(app).get("/metrics").expect(200);
    await request(app).get("/api/metrics").expect(200);
    const after = await renderMetrics();

    expect(after).not.toContain('route="/metrics"');
    expect(after).not.toContain('route="/api/metrics"');
  });

  it("exports bounded business outcomes without source names or identifiers", async () => {
    observePipelineStage({ stage: "ingestion", outcome: "success", durationMs: 1250 });
    observePipelineRun({
      status: "partial",
      trigger: "scheduled",
      durationMs: 4250,
      itemsIngested: 4,
      itemsNormalized: 3,
      duplicatesCount: 2,
      selectedCount: 1,
      errorsCount: 1,
      outputLanguage: "tr",
      editorialResult: "generated",
      sources: [{
        sourceId: "6a78b9d151136735ac82ec17",
        sourceName: "Confidential Partner Feed",
        sourceType: "rss",
        outcome: "success",
        fetched: 12,
        ingested: 4,
        signalAcceptedCount: 5,
        signalRejectedCount: 2,
        skippedOutOfRange: 5,
        skippedMissingPublishedAt: 0,
        durationMs: 900,
      }],
    });

    const metrics = await renderMetrics();
    expect(metrics).toContain('daily_ev_news_pipeline_runs_total{status="partial",trigger="scheduled",service="daily-ev-news-agent"}');
    expect(metrics).toContain('daily_ev_news_pipeline_items_total{kind="selected",service="daily-ev-news-agent"}');
    expect(metrics).toContain('daily_ev_news_source_attempts_total{source_type="rss",outcome="success",service="daily-ev-news-agent"}');
    expect(metrics).toContain('daily_ev_news_editorial_outputs_total{result="generated",language="tr",service="daily-ev-news-agent"}');
    expect(metrics).toContain('daily_ev_news_pipeline_stage_duration_seconds_count{service="daily-ev-news-agent",stage="ingestion",outcome="success"}');
    expect(metrics).not.toContain("Confidential Partner Feed");
    expect(metrics).not.toContain("6a78b9d151136735ac82ec17");
  });

  it("collapses unapproved metric dimensions to bounded fallback labels", async () => {
    observePipelineRun({
      status: "attacker-status",
      trigger: "attacker-trigger",
      durationMs: 1,
      itemsIngested: 0,
      itemsNormalized: 0,
      duplicatesCount: 0,
      selectedCount: 0,
      errorsCount: 0,
      outputLanguage: "xx",
      editorialResult: "attacker-result",
      sources: [{ sourceType: "custom-secret-adapter", outcome: "custom-outcome" }],
    });

    const metrics = await renderMetrics();
    expect(metrics).toContain('status="unknown",trigger="unknown"');
    expect(metrics).toContain('source_type="other",outcome="unknown",service="daily-ev-news-agent"');
    expect(metrics).toContain('result="unknown",language="unknown"');
    expect(metrics).not.toContain("custom-secret-adapter");
    expect(metrics).not.toContain("attacker-result");
  });

  it("does not let no-op polling runs erase the latest meaningful business outcome", async () => {
    observePipelineRun({
      status: "partial",
      trigger: "api",
      durationMs: 1200,
      itemsIngested: 8,
      itemsNormalized: 7,
      duplicatesCount: 1,
      selectedCount: 5,
      errorsCount: 2,
      outputLanguage: "tr",
      editorialResult: "generated",
      sources: [{
        sourceType: "rss",
        outcome: "success",
        fetched: 12,
        ingested: 8,
        signalAcceptedCount: 9,
        signalRejectedCount: 3,
      }],
    });
    observePipelineRun({
      status: "success",
      trigger: "scheduled",
      durationMs: 20,
      itemsIngested: 0,
      itemsNormalized: 0,
      duplicatesCount: 0,
      selectedCount: 0,
      errorsCount: 0,
      outputLanguage: "tr",
      editorialResult: "skipped",
      sources: [{ sourceType: "rss", skipped: true, outcome: "skipped" }],
    });

    const metrics = await renderMetrics();
    expect(metrics).toContain('daily_ev_news_pipeline_last_run_items{kind="selected",service="daily-ev-news-agent"} 5');
    expect(metrics).toContain('daily_ev_news_source_last_run_items{kind="signal_accepted",service="daily-ev-news-agent"} 9');
    expect(metrics).toContain('daily_ev_news_source_last_run_attempts{outcome="success",service="daily-ev-news-agent"} 1');
  });

  it("exports bounded MongoDB and delivery reliability signals without payload labels", async () => {
    observeMongoCommand({ commandName: "find", outcome: "success", durationMs: 125 });
    observeMongoCommand({ commandName: "secretTenantCollection", outcome: "failed", durationMs: 250 });
    setMongoPoolTelemetry({ checkedOut: 8, maxConnections: 40, waitQueue: 1 });
    observeMongoPoolCheckoutFailure();
    observeMongoTransaction("committed");
    observeMongoTransaction("aborted");
    setMongoWorkingSetUsage(0.72);
    setMongoReplication({ lagSeconds: 4.5, secondaries: 2 });
    setOutboxTelemetry("event", { pending: 3, processing: 1, failed: 2, dispatched: 10, dead: 1 }, 340);
    setOutboxTelemetry("catalog_projection", { pending: 2 }, 75);
    setOutboxTelemetry("catalog_broker", { failed: 1 }, 120);
    setDeadLetterTelemetry({ dead: 1, requeued: 2, resolved: 3 });
    setReliabilityCollectorStatus("delivery", true);

    const metrics = await renderMetrics();
    expect(metrics).toMatch(/daily_ev_news_mongodb_command_duration_seconds_count\{[^}]*command="find"[^}]*outcome="success"[^}]*\}/);
    expect(metrics).toMatch(/daily_ev_news_mongodb_command_duration_seconds_count\{[^}]*command="other"[^}]*outcome="failed"[^}]*\}/);
    expect(metrics).toContain('daily_ev_news_mongodb_pool_connections{state="checked_out",service="daily-ev-news-agent"} 8');
    expect(metrics).toContain('daily_ev_news_mongodb_wiredtiger_cache_usage_ratio{service="daily-ev-news-agent"} 0.72');
    expect(metrics).toContain('daily_ev_news_mongodb_replication_lag_seconds{service="daily-ev-news-agent"} 4.5');
    expect(metrics).toContain('daily_ev_news_outbox_oldest_undelivered_age_seconds{channel="event",service="daily-ev-news-agent"} 340');
    expect(metrics).toContain('daily_ev_news_dead_letters{status="dead",service="daily-ev-news-agent"} 1');
    expect(metrics).toContain('daily_ev_news_reliability_collector_up{collector="delivery",service="daily-ev-news-agent"} 1');
    expect(metrics).not.toContain("secretTenantCollection");
  });
});
