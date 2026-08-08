import { describe, expect, it } from "vitest";
import { expandListUrlTemplates, parsePublishedAtFromArticleHtml } from "../src/services/connectors/scrape.js";

describe("scrape publishedAt parser", () => {
  it("expands monthly archive templates across a lookback month boundary", () => {
    expect(expandListUrlTemplates(
      ["https://www.autohome.com.cn/news/{YYYYMM}/"],
      new Date("2026-08-02T00:00:00Z"),
      3,
    )).toEqual([
      "https://www.autohome.com.cn/news/202608/",
      "https://www.autohome.com.cn/news/202607/",
    ]);
  });
  it("parses publishDate from embedded JSON (Autohome style)", () => {
    const html = `
      <html><head><script id="__NEXT_DATA__" type="application/json">
      {"props":{"pageProps":{"news":{"publishDate":"2026-02-12 18:04:01"}}}}
      </script></head><body><article>content</article></body></html>
    `;
    const parsed = parsePublishedAtFromArticleHtml(html, "https://www.autohome.com.cn/news/202602/1312412.html");
    expect(parsed).not.toBeNull();
    expect(parsed?.toISOString()).toBe("2026-02-12T18:04:01.000Z");
  });

  it("parses publishTime from embedded JSON with slash date", () => {
    const html = `
      <html><body>
        <script>
          window.__DATA__ = {"publishTime":"2026/02/16 09:49:08"};
        </script>
      </body></html>
    `;
    const parsed = parsePublishedAtFromArticleHtml(html, "https://www.autohome.com.cn/news/202602/1312412.html");
    expect(parsed).not.toBeNull();
    expect(parsed?.toISOString()).toBe("2026-02-16T09:49:08.000Z");
  });

  it("parses far-east timezone offsets (+14:00) as absolute UTC instants", () => {
    const html = `
      <html><head>
        <meta property="article:published_time" content="2026-02-22T00:30:00+14:00" />
      </head><body></body></html>
    `;
    const parsed = parsePublishedAtFromArticleHtml(html, "https://example.com/far-east");
    expect(parsed).not.toBeNull();
    expect(parsed?.toISOString()).toBe("2026-02-21T10:30:00.000Z");
  });

  it("parses far-west timezone offsets (-12:00) as absolute UTC instants", () => {
    const html = `
      <html><head>
        <meta property="article:published_time" content="2026-02-21T23:45:00-12:00" />
      </head><body></body></html>
    `;
    const parsed = parsePublishedAtFromArticleHtml(html, "https://example.com/far-west");
    expect(parsed).not.toBeNull();
    expect(parsed?.toISOString()).toBe("2026-02-22T11:45:00.000Z");
  });
});
