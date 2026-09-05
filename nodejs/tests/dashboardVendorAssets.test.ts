import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import {
  DASHBOARD_CHART_JS_ASSET_NAME,
  DASHBOARD_CHART_JS_ROUTES,
  DASHBOARD_CHART_JS_VERSION,
  mountDashboardVendorAssets,
} from "../src/infrastructure/http/dashboardVendorAssets.js";

describe("dashboard vendor assets", () => {
  it("serves only the locked Chart.js UMD asset on root and API-prefixed dashboard paths", async () => {
    const app = express();
    mountDashboardVendorAssets(app);

    for (const route of DASHBOARD_CHART_JS_ROUTES) {
      const response = await request(app).get(route).expect(200);
      expect(response.headers["content-type"]).toMatch(/^text\/javascript/);
      expect(response.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(response.headers["cross-origin-resource-policy"]).toBe("same-origin");
      expect(response.text).toContain("window.Chart");
    }

    expect(DASHBOARD_CHART_JS_ASSET_NAME).toBe(`chart-${DASHBOARD_CHART_JS_VERSION}.umd.js`);
    await request(app).get("/dashboard/vendor/chart.umd.js.map").expect(404);
    await request(app).get("/dashboard/vendor/package.json").expect(404);
    await request(app).get("/node_modules/chart.js/dist/chart.umd.js").expect(404);
    await request(app).post(DASHBOARD_CHART_JS_ROUTES[0]).expect(404);
  });
});
