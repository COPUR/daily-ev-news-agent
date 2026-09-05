import { createRequire } from "node:module";
import path from "node:path";
import type { Express, NextFunction, Request, Response } from "express";

export const DASHBOARD_CHART_JS_VERSION = "4.5.1";
export const DASHBOARD_CHART_JS_ASSET_NAME = `chart-${DASHBOARD_CHART_JS_VERSION}.umd.js`;
export const DASHBOARD_CHART_JS_ROUTES = [
  `/dashboard/vendor/${DASHBOARD_CHART_JS_ASSET_NAME}`,
  `/api/dashboard/vendor/${DASHBOARD_CHART_JS_ASSET_NAME}`,
] as const;

const require = createRequire(import.meta.url);
const chartJsEntry = require.resolve("chart.js");
const chartJsUmdAsset = path.join(path.dirname(chartJsEntry), "chart.umd.js");

export function mountDashboardVendorAssets(app: Express): void {
  app.get(
    [...DASHBOARD_CHART_JS_ROUTES],
    (_request: Request, response: Response, next: NextFunction) => {
      response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      response.type("text/javascript");
      response.sendFile(chartJsUmdAsset, { acceptRanges: false, dotfiles: "deny" }, (error) => {
        if (error) next(error);
      });
    },
  );
}
