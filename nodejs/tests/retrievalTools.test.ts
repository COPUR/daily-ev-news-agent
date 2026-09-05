import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  chromiumDenyEgressArgs,
  extractReadableTextFromHtml,
  extractUrlsFromHtml,
  normalizeDomainInput,
  RenderedFetchBudget,
  renderedUpstreamHeaders,
} from "../src/services/retrievalTools.js";

describe("retrieval tools", () => {
  it("routes browser egress through the pinned public HTTP transport", () => {
    const source = fs.readFileSync(path.resolve("src/services/retrievalTools.ts"), "utf8");
    expect(source).toContain("startDenyAllBrowserProxy()");
    expect(source).toContain("args: chromiumDenyEgressArgs(denyProxy.url)");
    expect(source).toContain('serviceWorkers: "block"');
    expect(source).toContain('"RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport"');
    expect(source).toContain('context.routeWebSocket("**/*"');
    expect(source).toContain("await secureGetBuffer({");
    expect(source).toContain("renderedUpstreamHeaders(browserRequest.headers(), env.USER_AGENT)");
    expect(source).toContain("authorizeUrl: authorizeNavigation ? authorizeByRobots : undefined");
    expect(source).toContain('? "robots_disallowed"');
    expect(source).toContain("signal: renderAbortController.signal");
    expect(source).toContain("maxRequests: env.JS_RENDER_MAX_REQUESTS");
    expect(source).not.toMatch(/\[\s*"user-agent"/i);
    expect(source).not.toContain("await route.continue()");
  });

  it("forces Chromium through a deny proxy and disables direct DNS/UDP egress", () => {
    const args = chromiumDenyEgressArgs("http://127.0.0.1:43123");
    expect(args).toContain("--proxy-server=http://127.0.0.1:43123");
    expect(args).toContain("--proxy-bypass-list=<-loopback>");
    expect(args).toContain("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1");
    expect(args).toContain("--disable-quic");
    expect(args).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
  });

  it("replaces a page-controlled user-agent with the configured identity", () => {
    expect(renderedUpstreamHeaders({
      "user-agent": "Attacker-Controlled-UA/9.9",
      accept: "text/html",
      authorization: "Bearer must-not-forward",
    }, "DailyEVNewsAgentNode/1.0")).toEqual({
      "User-Agent": "DailyEVNewsAgentNode/1.0",
      accept: "text/html",
    });
  });

  it("bounds rendered request concurrency", async () => {
    const budget = new RenderedFetchBudget({
      maxRequests: 4,
      maxTotalBytes: 8_192,
      maxResponseBytes: 1_024,
      maxConcurrency: 2,
    });
    const first = await budget.beginRequest();
    const second = await budget.beginRequest();
    let thirdResolved = false;
    const thirdPromise = budget.beginRequest().then((permit) => {
      thirdResolved = true;
      return permit;
    });
    await Promise.resolve();
    expect(thirdResolved).toBe(false);
    first.complete(100);
    const third = await thirdPromise;
    expect(thirdResolved).toBe(true);
    second.complete(100);
    third.complete(100);
  });

  it("trips and rejects queued work when the render request budget is exceeded", async () => {
    const exceeded: string[] = [];
    const budget = new RenderedFetchBudget({
      maxRequests: 2,
      maxTotalBytes: 4_096,
      maxResponseBytes: 1_024,
      maxConcurrency: 1,
      onExceeded: (reason) => exceeded.push(reason),
    });
    const first = await budget.beginRequest();
    const queued = budget.beginRequest();
    await expect(budget.beginRequest()).rejects.toThrow("js_render_request_budget_exceeded");
    await expect(queued).rejects.toThrow("js_render_request_budget_exceeded");
    expect(exceeded).toEqual(["js_render_request_budget_exceeded"]);
    first.fail();
  });

  it("atomically reserves and enforces the aggregate rendered-byte budget", async () => {
    const exceeded: string[] = [];
    const budget = new RenderedFetchBudget({
      maxRequests: 4,
      maxTotalBytes: 2_048,
      maxResponseBytes: 2_048,
      maxConcurrency: 1,
      onExceeded: (reason) => exceeded.push(reason),
    });
    const first = await budget.beginRequest();
    expect(first.maxBytes).toBe(2_048);
    first.complete(1_024);
    const second = await budget.beginRequest();
    expect(second.maxBytes).toBe(1_024);
    second.complete(1_024);
    await expect(budget.beginRequest()).rejects.toThrow("js_render_aggregate_byte_budget_exceeded");
    expect(exceeded).toEqual(["js_render_aggregate_byte_budget_exceeded"]);
  });
  it("normalizes plain domains with https", () => {
    expect(normalizeDomainInput("example.com")).toBe("https://example.com/");
    expect(normalizeDomainInput("https://example.com/path")).toBe("https://example.com/path");
    expect(normalizeDomainInput("")).toBeNull();
  });

  it("extracts normalized absolute links, filters invalid, and deduplicates", () => {
    const html = `
      <html><body>
        <a href="/news/a">Article A</a>
        <a href="https://example.com/news/b?utm_source=x">Article B</a>
        <a href="mailto:test@example.com">Mail</a>
        <a href="javascript:void(0)">JS</a>
        <a href="/news/a">Article A Duplicate</a>
      </body></html>
    `;

    const links = extractUrlsFromHtml({
      html,
      baseUrl: "https://example.com",
      selectors: ["a[href]"],
      sameDomainOnly: true,
    });

    expect(links.length).toBe(2);
    expect(links[0]?.href).toBe("https://example.com/news/a");
    expect(links[1]?.href).toBe("https://example.com/news/b");
  });

  it("filters sponsored links with deny patterns for clean news crawling", () => {
    const html = `
      <html><body>
        <a href="/news/ev-battery-breakthrough">EV battery breakthrough</a>
        <a href="/sponsored/buy-ev-now">Sponsored: Buy EV now</a>
        <a href="/ads/promo-charge">Ad promo</a>
      </body></html>
    `;

    const links = extractUrlsFromHtml({
      html,
      baseUrl: "https://example.com",
      selectors: ["a[href]"],
      sameDomainOnly: true,
      denyPatterns: ["/sponsored", "/ads"],
    });

    expect(links.length).toBe(1);
    expect(links[0]?.href).toBe("https://example.com/news/ev-battery-breakthrough");
  });

  it("extracts readable article text instead of ad chrome", () => {
    const html = `
      <html lang="en">
      <head><title>Test EV News</title></head>
      <body>
        <header>Navigation</header>
        <aside class="ad-banner">ADVERTISEMENT Buy now and subscribe today.</aside>
        <article>
          <h1>Battery plant expansion reaches 20 GWh</h1>
          <p>Automaker announced a new battery facility with 20 GWh annual capacity in Europe.</p>
          <p>The project includes BMS software upgrades and faster charging architecture.</p>
        </article>
        <footer>Sponsored links and promotions</footer>
      </body>
      </html>
    `;

    const result = extractReadableTextFromHtml(html, "https://example.com/news/ev");
    expect(result.text).toContain("battery facility with 20 GWh");
    expect(result.text?.toLowerCase()).not.toContain("advertisement buy now");
  });

  it("parses Chinese date labels from list cards", () => {
    const html = `
      <html><body>
        <div class="news-item">
          <span class="date">2026年2月12日</span>
          <a href="/news/202602/1312412.html">小米汽车新进展</a>
        </div>
      </body></html>
    `;

    const links = extractUrlsFromHtml({
      html,
      baseUrl: "https://www.autohome.com.cn/news/202602/",
      selectors: ["a[href]"],
      sameDomainOnly: true,
    });

    expect(links.length).toBe(1);
    expect(links[0]?.href).toBe("https://www.autohome.com.cn/news/202602/1312412.html");
    expect(links[0]?.publishedAt?.toISOString().slice(0, 10)).toBe("2026-02-12");
  });
});
