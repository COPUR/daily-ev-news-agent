import { Registry, collectDefaultMetrics } from "prom-client";

export const metricsRegistry = new Registry();

metricsRegistry.setDefaultLabels({ service: "daily-ev-news-agent" });
collectDefaultMetrics({ register: metricsRegistry, prefix: "daily_ev_news_node_" });
