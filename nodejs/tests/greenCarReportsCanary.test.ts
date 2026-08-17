import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { extractUrlsFromHtml } from "../src/services/retrievalTools.js";
import { parseRssPayload } from "../src/services/connectors/rss.js";
import { runIngestionApplication } from "../src/services/ingestion/application.js";
import {
  assertSourceAccessPolicy,
  evaluateSourceAccess,
  type SourceAccessPolicy,
} from "../src/services/ingestion/sourceAccessPolicy.js";
import { evaluateRobots, parseRobotsTxt } from "../src/infrastructure/robots/robotsService.js";

const fixtureDir = path.resolve(process.cwd(), "tests/fixtures/greenCarReports");
const readFixture = (name: string) => fs.readFileSync(path.join(fixtureDir, name), "utf8");
const policy = JSON.parse(readFixture("access-policy.json")) as SourceAccessPolicy;

describe("GreenCarReports isolated access-control canary", () => {
  it("evaluates the approved canary fixture as disabled", () => {
    expect(() => assertSourceAccessPolicy(policy)).not.toThrow();
    expect(evaluateSourceAccess({ name: "GreenCarReports (Scrape)" }, policy)).toMatchObject({
      allowed: false,
      state: "disabled",
      policyId: "gcr-access-canary-2026-08-11",
      reasonCode: "ACCESS_BLOCKED_403",
    });
  });

  it("requires a separate human signature before production activation", () => {
    const productionPolicy: SourceAccessPolicy = { ...policy, environment: "production", approval: null };
    expect(() => assertSourceAccessPolicy(productionPolicy)).toThrow(/human approval signature/i);

    expect(() => assertSourceAccessPolicy({
      ...productionPolicy,
      approval: {
        approvedBy: "fixture-human-reviewer",
        approvedAt: "2026-08-11T08:00:00.000Z",
        signature: "human-approval:fixture-only-not-production",
      },
    })).not.toThrow();
  });

  it("rejects an unknown runtime environment instead of bypassing approval", () => {
    expect(() => assertSourceAccessPolicy({
      ...policy,
      environment: "unknown" as SourceAccessPolicy["environment"],
    })).toThrow(/environment must be canary or production/i);
  });

  it("routes zero connector traffic after applying the disabled canary policy", async () => {
    const scrapeConnector = vi.fn(async () => ({ records: [], warnings: [], errors: [] }));
    const appendRawItem = vi.fn();
    const recordSourceAttempt = vi.fn();
    const logStep = vi.fn(async () => undefined);

    const result = await runIngestionApplication({
      runId: "gcr-canary-run",
      lookbackDays: 3,
      respectPolling: false,
      requestRateLimitMs: 0,
      sourceConcurrency: 1,
      sourceAccessPolicy: policy,
      connectors: { scrape: scrapeConnector },
      persistence: {
        listEnabledSources: async () => [{
          id: "gcr-source-fixture",
          name: "GreenCarReports (Scrape)",
          sourceType: "scrape",
          pollingMinutes: 360,
          lastFetchedAt: null,
          config: { listUrls: ["https://www.greencarreports.com/news"] },
        }],
        appendRawItem,
        updateSourceConfig: vi.fn(async () => undefined),
        recordSourceAttempt,
      },
      logger: { logStep },
      normalizeUrl: (url) => url,
      now: new Date("2026-08-11T08:00:00.000Z"),
      delay: vi.fn(async () => undefined),
    });

    expect(scrapeConnector).not.toHaveBeenCalled();
    expect(appendRawItem).not.toHaveBeenCalled();
    expect(recordSourceAttempt).not.toHaveBeenCalled();
    expect(result).toMatchObject({ itemsIngested: 0, errorsCount: 0 });
    expect(result.sources[0]).toMatchObject({
      skipped: true,
      skipReason: "source_access_disabled",
      accessDecision: { allowed: false, state: "disabled" },
    });
    expect(logStep).toHaveBeenCalledWith(expect.objectContaining({
      message: "Source skipped (access disabled): GreenCarReports (Scrape)",
      payload: expect.objectContaining({ reasonCode: "ACCESS_BLOCKED_403" }),
    }));
  });

  it("replays bounded HTML and RSS fixtures without network access", async () => {
    const links = extractUrlsFromHtml({
      html: readFixture("list.html"),
      baseUrl: "https://www.greencarreports.com/news",
      selectors: ["a.title[href^='/news/']"],
      sameDomainOnly: true,
      limit: 2,
    });
    const records = await parseRssPayload(
      readFixture("feed.xml"),
      "GreenCarReports (Fixture)",
      2,
    );

    expect(links).toHaveLength(2);
    expect(links.every((item) => new URL(item.href).hostname.replace(/^www\./, "") === "greencarreports.com")).toBe(true);
    expect(records).toHaveLength(2);
    expect(records.map((item) => item.externalId)).toEqual([
      "https://www.greencarreports.com/news/2026-08-11-fixture-a",
      "https://www.greencarreports.com/news/2026-08-11-fixture-b",
    ]);
  });

  it("replays the robots fixture with agent-specific, case-sensitive rules", () => {
    const groups = parseRobotsTxt(readFixture("robots.txt"));
    expect(evaluateRobots(groups, "https://www.greencarreports.com/news/private/a", "DailyEVNewsAgentNode/1.0"))
      .toMatchObject({ allowed: false, crawlDelayMs: 5000 });
    expect(evaluateRobots(groups, "https://www.greencarreports.com/news/public/a", "DailyEVNewsAgentNode/1.0"))
      .toMatchObject({ allowed: true, crawlDelayMs: 5000 });
  });
});
