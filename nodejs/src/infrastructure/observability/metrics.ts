import { Router, type NextFunction, type Request, type Response } from "express";
import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from "prom-client";

const registry = new Registry();

registry.setDefaultLabels({ service: "daily-ev-news-agent" });
collectDefaultMetrics({ register: registry, prefix: "daily_ev_news_node_" });

const applicationUp = new Gauge({
  name: "daily_ev_news_application_up",
  help: "Whether the Daily EV News application process is running.",
  registers: [registry],
});

const httpRequests = new Counter({
  name: "daily_ev_news_http_requests_total",
  help: "Total HTTP requests completed by method, route template, and status code.",
  labelNames: ["method", "route", "status_code"] as const,
  registers: [registry],
});

const httpDuration = new Histogram({
  name: "daily_ev_news_http_request_duration_seconds",
  help: "HTTP request latency in seconds by method and normalized route template.",
  labelNames: ["method", "route"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [registry],
});

const httpInFlight = new Gauge({
  name: "daily_ev_news_http_requests_in_flight",
  help: "Current in-flight HTTP requests.",
  registers: [registry],
});

applicationUp.set(1);

export function normalizedRoute(request: Request): string {
  const routePath = request.route?.path;
  if (typeof routePath !== "string" || !routePath.startsWith("/")) return "unmatched";
  const baseUrl = String(request.baseUrl || "");
  const combined = `${baseUrl}${routePath}`.replace(/\/+/g, "/");
  return combined.length <= 180 ? combined : "oversized_route_template";
}

export function observeHttpRequest(request: Request, reply: Response, next: NextFunction): void {
  const path = String(request.originalUrl || request.url || "").split("?")[0];
  if (path === "/metrics" || path === "/api/metrics") {
    next();
    return;
  }

  const startedAt = process.hrtime.bigint();
  httpInFlight.inc();
  let completed = false;

  const complete = () => {
    if (completed) return;
    completed = true;
    const elapsedSeconds = Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;
    const labels = { method: request.method, route: normalizedRoute(request) };
    httpInFlight.dec();
    httpRequests.inc({ ...labels, status_code: String(reply.statusCode) });
    httpDuration.observe(labels, elapsedSeconds);
  };

  reply.once("finish", complete);
  reply.once("close", complete);
  next();
}

export function createMetricsRouter(): Router {
  const router = Router();
  router.get("/metrics", async (_request, reply) => {
    reply.setHeader("Content-Type", registry.contentType);
    reply.setHeader("Cache-Control", "no-store");
    reply.send(await registry.metrics());
  });
  return router;
}

export async function renderMetrics(): Promise<string> {
  return registry.metrics();
}
