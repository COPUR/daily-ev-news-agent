import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  urlRetrievalToolMock,
  extractUrlsFromHtmlMock,
  fetchWebsiteHtmlMock,
  fetchRssMock,
  discoverFeedCandidatesFromHtmlMock,
} = vi.hoisted(() => ({
  urlRetrievalToolMock: vi.fn(),
  extractUrlsFromHtmlMock: vi.fn(),
  fetchWebsiteHtmlMock: vi.fn(),
  fetchRssMock: vi.fn(),
  discoverFeedCandidatesFromHtmlMock: vi.fn(() => ["https://example.com/feed.xml"]),
}));

vi.mock("../src/infrastructure/robots/robotsService.js", () => ({
  RobotsService: class {
    async canFetch() { return { allowed: true, crawlDelayMs: null, source: "missing" }; }
  },
}));

vi.mock("../src/services/retrievalTools.js", () => ({
  urlRetrievalTool: urlRetrievalToolMock,
  extractUrlsFromHtml: extractUrlsFromHtmlMock,
  fetchWebsiteHtml: fetchWebsiteHtmlMock,
}));

vi.mock("../src/services/connectors/rss.js", () => ({
  fetchRss: fetchRssMock,
  discoverFeedCandidatesFromHtml: discoverFeedCandidatesFromHtmlMock,
}));

import { fetchScrape } from "../src/services/connectors/scrape.js";

describe("scrape connector fallback behavior", () => {
  beforeEach(() => {
    urlRetrievalToolMock.mockReset();
    extractUrlsFromHtmlMock.mockReset();
    fetchWebsiteHtmlMock.mockReset();
    fetchRssMock.mockReset();
    discoverFeedCandidatesFromHtmlMock.mockClear();
  });

  it("uses selector fallback when configured selector returns no links", async () => {
    urlRetrievalToolMock.mockResolvedValueOnce({
      response: [],
      url: "https://example.com/news",
      html: "<html><a class='fallback' href='/news/a'>Article A</a></html>",
      blocked: false,
      blockedReason: null,
    });
    extractUrlsFromHtmlMock.mockReturnValueOnce([
          {
            href: "https://example.com/news/a",
            title: "Article A",
            publishedAt: new Date("2026-02-16T00:00:00.000Z"),
          },
        ]);

    const result = await fetchScrape(
      {
        listUrls: ["https://example.com/news"],
        articleLinkSelector: "a.card-link",
        sameDomainOnly: true,
        linkLimit: 25,
        resolveArticleDates: false,
        scrapeRssFallback: false,
      },
      "Example Scrape",
    );

    expect(result.errors).toEqual([]);
    expect(result.records.length).toBe(1);
    expect(result.records[0]?.url).toBe("https://example.com/news/a");
    expect(result.warnings.some((item) => item.startsWith("selector_fallback_used:https://example.com/news"))).toBe(true);
    expect(urlRetrievalToolMock).toHaveBeenCalledTimes(1);
    expect(extractUrlsFromHtmlMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to discovered RSS feed when scrape list page has no links", async () => {
    urlRetrievalToolMock.mockResolvedValue({
      response: [],
      url: "https://example.com/news",
      html: "<html><head><link rel='alternate' type='application/rss+xml' href='/feed.xml'></head></html>",
      blocked: false,
      blockedReason: null,
    });

    fetchRssMock.mockResolvedValue({
      records: [
        {
          externalId: "rss-1",
          title: "Feed Article",
          url: "https://example.com/news/feed-article",
          publishedAt: new Date("2026-02-16T00:00:00.000Z"),
          payload: { sourceName: "Example Scrape" },
        },
      ],
      warnings: [],
      errors: [],
    });

    const result = await fetchScrape(
      {
        listUrls: ["https://example.com/news"],
        sameDomainOnly: true,
        linkLimit: 25,
        resolveArticleDates: false,
      },
      "Example Scrape",
    );

    expect(result.errors).toEqual([]);
    expect(result.records.length).toBe(1);
    expect(result.records[0]?.payload).toMatchObject({ via: "rss_fallback", listUrl: "https://example.com/news" });
    expect(result.warnings.some((item) => item.startsWith("scrape_rss_fallback_used:https://example.com/news"))).toBe(true);
    expect(fetchRssMock).toHaveBeenCalledWith({ url: "https://example.com/feed.xml" }, "Example Scrape");
    expect(fetchWebsiteHtmlMock).not.toHaveBeenCalled();
  });

  it("short-circuits a blocked list page without retrying selector or RSS fallbacks", async () => {
    urlRetrievalToolMock.mockResolvedValue({
      response: [],
      url: "https://example.com/news",
      html: "<html>Access denied</html>",
      blocked: true,
      blockedReason: "status:403",
    });

    const result = await fetchScrape(
      {
        listUrls: ["https://example.com/news"],
        articleLinkSelector: "a.card-link",
        resolveArticleDates: false,
      },
      "Example Scrape",
    );

    expect(result.records).toEqual([]);
    expect(result.warnings).toEqual(["source_blocked:https://example.com/news:status:403"]);
    expect(result.errors).toEqual(["Could not fetch list page: https://example.com/news"]);
    expect(urlRetrievalToolMock).toHaveBeenCalledTimes(1);
    expect(extractUrlsFromHtmlMock).not.toHaveBeenCalled();
    expect(fetchWebsiteHtmlMock).not.toHaveBeenCalled();
    expect(fetchRssMock).not.toHaveBeenCalled();
  });

  it("preserves a blocked source by using only an explicitly configured RSS fallback", async () => {
    urlRetrievalToolMock.mockResolvedValue({
      response: [],
      url: "https://example.com/news",
      html: "<html>Access denied</html>",
      blocked: true,
      blockedReason: "status:403",
    });
    fetchRssMock.mockResolvedValue({
      records: [{
        externalId: "rss-recovery-1",
        title: "Recovered through approved feed",
        url: "https://example.com/news/recovered",
        publishedAt: new Date("2026-08-09T04:00:00.000Z"),
        payload: { sourceName: "Example Scrape" },
      }],
      warnings: [],
      errors: [],
    });

    const result = await fetchScrape({
      listUrls: ["https://example.com/news"],
      rssFallbackUrls: ["https://feeds.example.com/news.xml"],
      articleLinkSelector: "a.card-link",
      resolveArticleDates: false,
    }, "Example Scrape");

    expect(fetchRssMock).toHaveBeenCalledWith({ url: "https://feeds.example.com/news.xml" }, "Example Scrape");
    expect(result.records).toHaveLength(1);
    expect(result.records[0]?.payload).toMatchObject({
      via: "configured_rss_fallback",
      listUrl: "https://example.com/news",
      fallbackUrl: "https://feeds.example.com/news.xml",
    });
    expect(result.warnings).toEqual(expect.arrayContaining([
      "source_blocked:https://example.com/news:status:403",
      "scrape_configured_rss_fallback_used:https://example.com/news:https://feeds.example.com/news.xml",
    ]));
    expect(result.errors).toEqual([]);
    expect(extractUrlsFromHtmlMock).not.toHaveBeenCalled();
    expect(fetchWebsiteHtmlMock).not.toHaveBeenCalled();
  });

  it("skips pagination/list links even when a date is present", async () => {
    urlRetrievalToolMock.mockResolvedValue({
      response: [
        {
          href: "https://deeplearning.ai/the-batch/page/2",
          title: "The Batch (Page 2)",
          publishedAt: new Date("2026-02-17T00:00:00.000Z"),
        },
      ],
      url: "https://deeplearning.ai/the-batch/",
      blocked: false,
      blockedReason: null,
    });

    const result = await fetchScrape(
      {
        listUrls: ["https://deeplearning.ai/the-batch/"],
        sameDomainOnly: true,
        linkLimit: 25,
        resolveArticleDates: false,
        scrapeRssFallback: false,
      },
      "The Batch (DeepLearning.ai)",
    );

    expect(result.records).toHaveLength(0);
    expect(result.warnings.some((item) => item.startsWith("list_page_skipped:https://deeplearning.ai/the-batch/page/2"))).toBe(true);
  });

  it("does not emit early_stop warning when threshold is reached at end of list", async () => {
    const inWindow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const outOfRange = new Date("2000-01-01T00:00:00.000Z");
    const links = [
      { href: "https://example.com/news/1", title: "newest", publishedAt: inWindow },
      ...Array.from({ length: 8 }, (_, index) => ({
        href: `https://example.com/news/old-${index + 1}`,
        title: `old ${index + 1}`,
        publishedAt: outOfRange,
      })),
    ];

    urlRetrievalToolMock.mockResolvedValue({
      response: links,
      url: "https://example.com/news",
      blocked: false,
      blockedReason: null,
    });

    const result = await fetchScrape(
      {
        listUrls: ["https://example.com/news"],
        articleLinkSelector: "a[href]",
        sameDomainOnly: true,
        linkLimit: 25,
        resolveArticleDates: false,
        stopAfterOutOfRangeStreak: 8,
      },
      "Example Scrape",
    );

    expect(result.records).toHaveLength(9);
    expect(result.warnings.some((item) => item.startsWith("early_stop:"))).toBe(false);
  });

  it("emits early_stop warning when threshold truncates remaining candidates", async () => {
    const inWindow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const outOfRange = new Date("2000-01-01T00:00:00.000Z");
    const links = [
      { href: "https://example.com/news/1", title: "newest", publishedAt: inWindow },
      ...Array.from({ length: 8 }, (_, index) => ({
        href: `https://example.com/news/old-${index + 1}`,
        title: `old ${index + 1}`,
        publishedAt: outOfRange,
      })),
      { href: "https://example.com/news/late-in-window", title: "late in window", publishedAt: inWindow },
    ];

    urlRetrievalToolMock.mockResolvedValue({
      response: links,
      url: "https://example.com/news",
      blocked: false,
      blockedReason: null,
    });

    const result = await fetchScrape(
      {
        listUrls: ["https://example.com/news"],
        articleLinkSelector: "a[href]",
        sameDomainOnly: true,
        linkLimit: 25,
        resolveArticleDates: false,
        stopAfterOutOfRangeStreak: 8,
      },
      "Example Scrape",
    );

    expect(result.warnings.some((item) => item.startsWith("early_stop:"))).toBe(true);
    expect(result.records).toHaveLength(9);
    expect(result.records.some((item) => item.url === "https://example.com/news/late-in-window")).toBe(false);
  });
});
