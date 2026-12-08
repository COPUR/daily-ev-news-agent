import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildPipelineTrace } from "../src/services/pipelineTrace.js";
import { runIngestionApplication } from "../src/services/ingestion/application.js";
import { NEWS_SOURCE_CATALOG } from "../src/services/newsSources/catalog.js";
import { extractUrlsFromHtml } from "../src/services/retrievalTools.js";

const appJs = fs.readFileSync(path.resolve("public/dashboard/app.js"), "utf8");

describe("Run d4e73249 trace & scraper regression guards", () => {
  it("(a) prevents Automobilwoche from matching site navigation links such as /autohandel, /events, /ueber-uns", () => {
    const automobilwoche = NEWS_SOURCE_CATALOG.find((s) => s.name === "Automobilwoche (Scrape)");
    expect(automobilwoche).toBeDefined();

    const navHtml = `
      <html><body>
        <header><nav>
          <a href="https://www.automobilwoche.de/autohandel">Autohandel</a>
          <a href="https://www.automobilwoche.de/events">Events</a>
          <a href="https://www.automobilwoche.de/ueber-uns">Ueber uns</a>
        </nav></header>
        <main>
          <a href="https://www.automobilwoche.de/autohandel">Autohandel Hub</a>
          <a href="https://www.automobilwoche.de/bc-online/amw-ev-battery-2026">EV Battery Article</a>
        </main>
      </body></html>
    `;
    const cfg = automobilwoche!.config as Record<string, any>;
    const links = extractUrlsFromHtml({
      html: navHtml,
      baseUrl: "https://www.automobilwoche.de/nachrichten",
      selectors: cfg.articleLinkSelectors,
      sameDomainOnly: Boolean(cfg.sameDomainOnly),
      allowPatterns: cfg.allowPatterns,
      denyPatterns: cfg.denyPatterns,
      limit: 40,
    });
    const urls = links.map((item) => item.href);
    expect(urls).not.toContain("https://www.automobilwoche.de/autohandel");
    expect(urls).not.toContain("https://www.automobilwoche.de/events");
    expect(urls).not.toContain("https://www.automobilwoche.de/ueber-uns");
  });

  it("(b) reports wall-clock Fetch & Signal duration separately from summed per-source duration", () => {
    const trace = buildPipelineTrace({
      run: {
        _id: "run-wallclock",
        status: "success",
        trigger: "manual",
        startedAt: new Date("2026-12-05T19:32:00.000Z"),
        finishedAt: new Date("2026-12-05T19:33:00.000Z"),
        durationMs: 60_000,
        itemsIngested: 2,
        itemsNormalized: 2,
        duplicatesCount: 0,
        selectedCount: 0,
        errorsCount: 0,
        summary: { sources: [] },
      },
      logs: [
        { _id: "s1", runId: "run-wallclock", ts: new Date(), level: "info", step: "ingestion", sourceId: "src-1", message: "Source ingested: A", durationMs: 30_000 },
        { _id: "s2", runId: "run-wallclock", ts: new Date(), level: "info", step: "ingestion", sourceId: "src-2", message: "Source ingested: B", durationMs: 30_000 },
        { _id: "s3", runId: "run-wallclock", ts: new Date(), level: "info", step: "ingestion", sourceId: "src-3", message: "Source ingested: C", durationMs: 30_000 },
        { _id: "s4", runId: "run-wallclock", ts: new Date(), level: "info", step: "ingestion", sourceId: "src-4", message: "Source ingested: D", durationMs: 30_000 },
        { _id: "done", runId: "run-wallclock", ts: new Date(), level: "info", step: "ingestion", message: "Ingestion completed", durationMs: 42_000 },
      ],
    });

    const ingestionStage = trace.stages.find((s) => s.id === "ingestion") as any;
    expect(ingestionStage.durationMs).toBe(42_000);
    expect(ingestionStage.summedSourceDurationMs).toBe(120_000);
  });

  it("(c) auto-marks and backs off 403-blocked sources instead of counting them as run errors", async () => {
    const recordAttempt = vi.fn(async () => undefined);
    const result = await runIngestionApplication({
      runId: "run-403-backoff",
      lookbackDays: 3,
      respectPolling: false,
      requestRateLimitMs: 0,
      sourceConcurrency: 2,
      connectors: {
        scrape: async () => ({
          records: [],
          warnings: ["source_blocked:https://www.greencarreports.com/news:http_403"],
          errors: ["Could not fetch list page: https://www.greencarreports.com/news"],
        }),
      },
      persistence: {
        listEnabledSources: async () => [{
          id: "gcr-1",
          name: "GreenCarReports (Scrape)",
          sourceType: "scrape",
          pollingMinutes: 360,
          lastFetchedAt: null,
          nextAttemptAt: null,
          consecutiveFailures: 0,
          config: { listUrls: ["https://www.greencarreports.com/news"] },
        }],
        appendRawItem: async () => ({ id: "raw-1", created: true }),
        updateSourceConfig: async () => undefined,
        recordSourceAttempt: recordAttempt,
      },
      logger: { logStep: async () => undefined },
      normalizeUrl: (u) => u,
      now: new Date("2026-12-05T19:35:00.000Z"),
    });

    expect(result.errorsCount).toBe(0);
    expect((result.sources[0] as any).outcome).toBe("blocked");
    expect(recordAttempt).toHaveBeenCalledWith(
      "gcr-1",
      expect.objectContaining({
        outcome: "blocked",
      }),
    );
  });

  it("(d) shows 'no new stories since the last run' in UI when < 5 new items skip Rank & Draft", () => {
    expect(appJs).toContain("no new stories since the last run");
    expect(appJs).toContain("row.id ?? row._id");
  });
});
