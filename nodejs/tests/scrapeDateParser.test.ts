import { describe, expect, it } from "vitest";
import { parsePublishedAtFromArticleHtml } from "../src/services/connectors/scrape.js";

describe("scrape publishedAt parser", () => {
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
});

