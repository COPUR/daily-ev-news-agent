import request from "supertest";
import { describe, expect, it } from "vitest";
import { createInternalMetricsApp } from "../src/infrastructure/observability/internalMetricsServer.js";

describe("internal metrics listener", () => {
  it("exposes only the no-store Prometheus scrape endpoint", async () => {
    const app = createInternalMetricsApp();
    const metrics = await request(app).get("/metrics").expect(200);
    expect(metrics.headers["cache-control"]).toBe("no-store");
    expect(metrics.headers["x-content-type-options"]).toBe("nosniff");
    expect(metrics.text).toContain("daily_ev_news_application_up");

    await request(app).get("/health").expect(404);
    await request(app).get("/api/metrics").expect(404);
    await request(app).post("/metrics").expect(404);
  });
});
