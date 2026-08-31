import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dashboardsRoot = new URL("../../k8s/observability/dashboards/", import.meta.url);

function dashboard(name: string) {
  return JSON.parse(readFileSync(new URL(name, dashboardsRoot), "utf8")) as {
    uid: string;
    title: string;
    panels: Array<{ title?: string; targets?: Array<{ expr?: string }> }>;
  };
}

describe("Grafana report contracts", () => {
  it("provides an executive business outcomes report", () => {
    const report = dashboard("daily-ev-business-outcomes.json");
    const queries = report.panels.flatMap((panel) => panel.targets ?? []).map((target) => target.expr ?? "").join("\n");

    expect(report.uid).toBe("daily-ev-business-outcomes");
    expect(report.title).toBe("Daily EV News Agent - Business Outcomes");
    expect(report.panels.length).toBeGreaterThanOrEqual(10);
    expect(queries).toContain("daily_ev_news_pipeline_last_run_items");
    expect(queries).toContain("daily_ev_news_source_last_run_items");
    expect(queries).toContain("daily_ev_news_editorial_outputs_total");
    expect(queries).not.toMatch(/source_(?:id|name)|article_(?:id|title)|model=/i);
  });

  it("provides a technical operations report with metrics and redacted logs", () => {
    const report = dashboard("daily-ev-technical-operations.json");
    const queries = report.panels.flatMap((panel) => panel.targets ?? []).map((target) => target.expr ?? "").join("\n");

    expect(report.uid).toBe("daily-ev-technical-operations");
    expect(report.title).toBe("Daily EV News Agent - Technical Operations");
    expect(report.panels.length).toBeGreaterThanOrEqual(10);
    expect(queries).toContain("daily_ev_news_http_requests_total");
    expect(queries).toContain("daily_ev_news_pipeline_stage_duration_seconds_bucket");
    expect(queries).toContain("daily_ev_news_source_duration_seconds_bucket");
    expect(queries).toContain("daily_ev_news_mongodb_pool_connections");
    expect(queries).toContain("daily_ev_news_mongodb_wiredtiger_cache_usage_ratio");
    expect(queries).toContain("daily_ev_news_mongodb_replication_lag_seconds");
    expect(queries).toContain("daily_ev_news_outbox_oldest_undelivered_age_seconds");
    expect(queries).toContain("daily_ev_news_dead_letters");
    expect(queries).toContain("k8s_namespace_name=\"daily-ev-news\"");
  });
});
