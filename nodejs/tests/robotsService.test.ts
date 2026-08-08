import { describe, expect, it } from "vitest";
import { evaluateRobots, parseRobotsTxt } from "../src/infrastructure/robots/robotsService.js";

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
});
