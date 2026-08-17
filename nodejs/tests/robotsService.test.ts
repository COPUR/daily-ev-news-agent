import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { evaluateRobots, parseRobotsTxt, RobotsService } from "../src/infrastructure/robots/robotsService.js";

describe("robots policy", () => {
  const groups = parseRobotsTxt(`
User-agent: *
Disallow: /private
Allow: /private/public
Crawl-delay: 2

User-agent: DailyEVNewsAgentNode
Disallow: /blocked
Allow: /blocked/press
Crawl-delay: 5
`);

  it("uses the most specific user-agent group and longest matching rule", () => {
    expect(evaluateRobots(groups, "https://example.com/blocked/story", "DailyEVNewsAgentNode/1.0")).toMatchObject({ allowed: false, crawlDelayMs: 5000 });
    expect(evaluateRobots(groups, "https://example.com/blocked/press/release", "DailyEVNewsAgentNode/1.0")).toMatchObject({ allowed: true });
  });

  it("keeps path matching case-sensitive", () => {
    expect(evaluateRobots(groups, "https://example.com/Blocked/story", "DailyEVNewsAgentNode/1.0").allowed).toBe(true);
  });

  it("falls back to wildcard rules for another agent", () => {
    expect(evaluateRobots(groups, "https://example.com/private/a", "OtherBot/1.0")).toMatchObject({ allowed: false, crawlDelayMs: 2000 });
  });

  it("loads and caches a bounded robots fixture without live network access", async () => {
    const body = fs.readFileSync(
      path.resolve(process.cwd(), "tests/fixtures/greenCarReports/robots.txt"),
      "utf8",
    );
    const fetchText = vi.fn(async () => ({
      requestedUrl: "https://www.greencarreports.com/robots.txt",
      finalUrl: "https://www.greencarreports.com/robots.txt",
      statusCode: 200,
      body,
      contentType: "text/plain",
    }));
    const service = new RobotsService({
      userAgent: "DailyEVNewsAgentNode/1.0",
      timeoutMs: 500,
      ttlMs: 60_000,
      fetchText: fetchText as any,
    });

    await expect(service.canFetch("https://www.greencarreports.com/news/private/a"))
      .resolves.toMatchObject({ allowed: false, crawlDelayMs: 5000 });
    await expect(service.canFetch("https://www.greencarreports.com/news/public/a"))
      .resolves.toMatchObject({ allowed: true, crawlDelayMs: 5000 });
    expect(fetchText).toHaveBeenCalledTimes(1);
  });
});
