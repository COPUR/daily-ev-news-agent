import { describe, expect, it } from "vitest";
import { boundedRssItems, canonicalizeKnownRssUrl, discoverFeedCandidatesFromHtml } from "../src/services/connectors/rss.js";

describe("rss connector canonicalization", () => {
  it("rewrites InsideEVs root rss path to machine feed path", () => {
    expect(canonicalizeKnownRssUrl("https://insideevs.com/rss/")).toBe("https://insideevs.com/rss/articles/all/");
    expect(canonicalizeKnownRssUrl("https://www.insideevs.com/rss")).toBe("https://www.insideevs.com/rss/articles/all/");
  });

  it("leaves non-InsideEVs feeds unchanged", () => {
    expect(canonicalizeKnownRssUrl("https://electrek.co/feed/")).toBe("https://electrek.co/feed/");
  });

  it("discovers feed candidates from html feed links", () => {
    const html = `
      <html>
        <head>
          <link rel="alternate" type="application/rss+xml" href="/rss/articles/all/" />
          <link rel="alternate" type="application/atom+xml" href="/atom.xml" />
        </head>
        <body>
          <a href="/feed/">Feed</a>
          <a href="https://example.com/news">News</a>
        </body>
      </html>
    `;

    const candidates = discoverFeedCandidatesFromHtml(html, "https://example.com/newsroom/");
    expect(candidates[0]).toBe("https://example.com/rss/articles/all/");
    expect(candidates).toContain("https://example.com/feed/");
    expect(candidates).toContain("https://example.com/atom.xml");
  });

  it("sorts newest-first and applies an explicit bounded item limit", () => {
    const items = [
      { title: "old", isoDate: "2026-01-01T00:00:00.000Z" },
      { title: "new", isoDate: "2026-08-10T00:00:00.000Z" },
      { title: "middle", isoDate: "2026-06-01T00:00:00.000Z" },
    ];

    expect(boundedRssItems(items, 2).map((item) => item.title)).toEqual(["new", "middle"]);
    expect(boundedRssItems(items, undefined)).toEqual(items);
  });
});
