import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import {
  createMetricsRouter,
  observeHttpRequest,
  renderMetrics,
} from "../src/infrastructure/observability/metrics.js";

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
});
