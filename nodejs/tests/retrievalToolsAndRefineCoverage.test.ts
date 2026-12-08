import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CitationReference } from "../src/types/domain.js";

const MOCKED_MODULES = [
  "../src/config/env.js",
  "../src/infrastructure/http/publicHttpClient.js",
  "../src/infrastructure/robots/robotsService.js",
  "../src/services/llmGateway/index.js",
  "playwright",
] as const;

let envSnapshot: NodeJS.ProcessEnv = {};

beforeAll(() => {
  envSnapshot = { ...process.env };
});

function restoreEnvSnapshot() {
  for (const key of Object.keys(process.env)) {
    if (!(key in envSnapshot)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(envSnapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  for (const mod of MOCKED_MODULES) {
    vi.doUnmock(mod);
  }
  vi.resetModules();
  restoreEnvSnapshot();
});

afterAll(() => {
  for (const mod of MOCKED_MODULES) {
    vi.doUnmock(mod);
  }
  vi.resetModules();
  restoreEnvSnapshot();
});

class TestPublicHttpPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublicHttpPolicyError";
  }
}

async function loadRetrievalModule(options?: {
  rateLimitSeconds?: string;
  minChars?: string;
  jsFallback?: string;
  robotsAllowed?: boolean;
}) {
  vi.resetModules();
  process.env.SKIP_DOTENV_LOAD = "true";
  process.env.REQUEST_RATE_LIMIT_SECONDS = options?.rateLimitSeconds ?? "0";
  process.env.REQUEST_TIMEOUT_SECONDS = "5";
  process.env.EXTRACTION_MIN_CHARS = options?.minChars ?? "100";
  process.env.EXTRACTION_JS_RENDER_FALLBACK = options?.jsFallback ?? "true";

  const secureGetText = vi.fn(async () => ({
    statusCode: 200,
    finalUrl: "https://example.com/final",
    body: "<html><body><article><h1>EV News</h1><p>Battery production expanded in Europe significantly this quarter.</p></article></body></html>",
    headers: {},
  }));
  const secureGetBuffer = vi.fn(async () => ({
    statusCode: 200,
    finalUrl: "https://example.com/final",
    body: Buffer.from("<html><body><p>ok</p></body></html>"),
    headers: {
      "content-type": "text/html",
      "set-cookie": "secret=1",
      "x-bad-header": "a\r\nb",
      "x-array-header": ["v1", "v2"],
      "x-clean": "ok",
    } as Record<string, unknown>,
  }));
  const resolvePublicHttpUrl = vi.fn(async () => ({ address: "93.184.216.34", family: 4 }));
  const canFetch = vi.fn(async () => ({
    allowed: options?.robotsAllowed ?? true,
    crawlDelayMs: null,
    source: "robots" as const,
  }));

  vi.doMock("../src/infrastructure/http/publicHttpClient.js", () => ({
    PublicHttpPolicyError: TestPublicHttpPolicyError,
    resolvePublicHttpUrl,
    SCRAPER_HTTP_RETRY_POLICY: {
      maxAttempts: 1,
      retryableStatusCodes: [500],
      terminalStatusCodes: [403],
      retryNetworkErrors: false,
    },
    secureGetBuffer,
    secureGetText,
  }));

  vi.doMock("../src/infrastructure/robots/robotsService.js", () => ({
    RobotsService: class {
      canFetch = canFetch;
    },
  }));

  const mod = await import("../src/services/retrievalTools.js");
  return {
    mod,
    secureGetText,
    secureGetBuffer,
    resolvePublicHttpUrl,
    canFetch,
  };
}

describe("retrievalTools additional coverage", () => {
  it("handles RenderedFetchBudget exceed, waiter rejection, invalid complete bytes, and idempotent release", async () => {
    const { mod } = await loadRetrievalModule();
    const budget = new mod.RenderedFetchBudget({
      maxRequests: 5,
      maxTotalBytes: 4096,
      maxResponseBytes: 2048,
      maxConcurrency: 1,
      onExceeded: () => {
        throw new Error("cleanup boom");
      },
    });

    const p1 = await budget.beginRequest();
    const queued = budget.beginRequest();
    const err = budget.exceed("manual_abort");
    expect(err).toBeInstanceOf(mod.RenderedFetchBudgetExceededError);
    expect(err.reason).toBe("manual_abort");
    await expect(queued).rejects.toThrow("manual_abort");
    await expect(budget.beginRequest()).rejects.toThrow("manual_abort");
    p1.fail();
    p1.fail();

    const budget2 = new mod.RenderedFetchBudget({
      maxRequests: 3,
      maxTotalBytes: 2048,
      maxResponseBytes: 2048,
      maxConcurrency: 1,
    });
    const p2 = await budget2.beginRequest();
    expect(() => p2.complete(-1)).toThrow("js_render_aggregate_byte_budget_exceeded");
    p2.complete(10); // already released, should be no-op

    const budget3 = new mod.RenderedFetchBudget({
      maxRequests: 3,
      maxTotalBytes: 2048,
      maxResponseBytes: 1024,
      maxConcurrency: 1,
    });
    const p3 = await budget3.beginRequest();
    expect(() => p3.complete(1025)).toThrow("js_render_aggregate_byte_budget_exceeded");
  });

  it("handles invalid URLs, robots disallow, block status/patterns, and fetch errors in fetchWebsiteHtml", async () => {
    const { mod, secureGetText } = await loadRetrievalModule();

    const invalid = await mod.fetchWebsiteHtml("   ");
    expect(invalid).toEqual({
      requestedUrl: "   ",
      finalUrl: "   ",
      html: null,
      statusCode: null,
      blocked: false,
      blockedReason: "invalid_url",
    });
    expect(mod.normalizeDomainInput("http://[::1")).toBeNull();

    // Block by HTTP status
    secureGetText.mockResolvedValueOnce({
      statusCode: 403,
      finalUrl: "https://example.com/",
      body: "Forbidden",
      headers: {},
    });
    const statusBlocked = await mod.fetchWebsiteHtml("example.com");
    expect(statusBlocked).toMatchObject({ blocked: true, blockedReason: "status:403", statusCode: 403 });

    // Strong block pattern
    secureGetText.mockResolvedValueOnce({
      statusCode: 200,
      finalUrl: "https://example.com/",
      body: "<html><head><title>Just a moment...</title></head></html>",
      headers: {},
    });
    const strongBlocked = await mod.fetchWebsiteHtml("https://example.com/");
    expect(strongBlocked).toMatchObject({ blocked: true, blockedReason: "pattern:cf_just_a_moment" });

    // Single weak hit is NOT blocked
    secureGetText.mockResolvedValueOnce({
      statusCode: 200,
      finalUrl: "https://example.com/",
      body: "<html><body><p>Article discussing access denied errors.</p></body></html>",
      headers: {},
    });
    const singleWeak = await mod.fetchWebsiteHtml("https://example.com/");
    expect(singleWeak).toMatchObject({ blocked: false, blockedReason: null });

    // Two weak hits ARE blocked
    secureGetText.mockResolvedValueOnce({
      statusCode: 200,
      finalUrl: "https://example.com/",
      body: "<html><body><p>Access Denied. Please solve captcha.</p></body></html>",
      headers: {},
    });
    const twoWeak = await mod.fetchWebsiteHtml("https://example.com/");
    expect(twoWeak).toMatchObject({ blocked: true, blockedReason: "pattern:access_denied+captcha" });

    // Empty HTML body
    secureGetText.mockResolvedValueOnce({
      statusCode: 200,
      finalUrl: "https://example.com/",
      body: "",
      headers: {},
    });
    const emptyBody = await mod.fetchWebsiteHtml("https://example.com/");
    expect(emptyBody).toMatchObject({ blocked: false, blockedReason: null, html: "" });

    // Network error
    secureGetText.mockRejectedValueOnce(new Error("socket hang up"));
    const failed = await mod.fetchWebsiteHtml("https://example.com/");
    expect(failed).toMatchObject({ blocked: false, blockedReason: "fetch_failed", html: null, statusCode: null });

    // Robots disallow
    const disallowedHarness = await loadRetrievalModule({ robotsAllowed: false });
    const robotsBlocked = await disallowedHarness.mod.fetchWebsiteHtml("https://example.com/private");
    expect(robotsBlocked).toMatchObject({
      blocked: true,
      blockedReason: "robots_disallowed",
      html: null,
      statusCode: null,
    });
  });

  it("serializes per-host requests with rate limit and keeps chain alive on failure", async () => {
    const { mod, secureGetText } = await loadRetrievalModule({ rateLimitSeconds: "0.02" });
    secureGetText
      .mockRejectedValueOnce(new Error("first failed"))
      .mockResolvedValueOnce({
        statusCode: 200,
        finalUrl: "https://throttle.example.com/2",
        body: "<html><body>ok</body></html>",
        headers: {},
      });

    const [first, second] = await Promise.all([
      mod.fetchWebsiteHtml("https://throttle.example.com/1"),
      mod.fetchWebsiteHtml("https://throttle.example.com/2"),
    ]);

    expect(first.blockedReason).toBe("fetch_failed");
    expect(second.statusCode).toBe(200);
    expect(second.blocked).toBe(false);
  });

  it("covers jsRender path including route fulfillment, header filtering, abort branches, and failures", async () => {
    const { mod, resolvePublicHttpUrl, secureGetBuffer } = await loadRetrievalModule();

    // Pre-flight public HTTP resolution error
    resolvePublicHttpUrl.mockRejectedValueOnce(new TestPublicHttpPolicyError("private ip"));
    const preflightFail = await mod.fetchWebsiteHtml("https://example.com/js", { jsRender: true });
    expect(preflightFail).toMatchObject({ html: null, blocked: false, blockedReason: "js_render_failed" });

    // Mock playwright for full jsRender path
    type RouteHandler = (route: any) => Promise<void>;
    type WsHandler = (ws: { close: () => void }) => void;
    let capturedRouteHandler: RouteHandler | null = null;
    let capturedWsHandler: WsHandler | null = null;
    const browserClose = vi.fn(async () => undefined);
    const contextClose = vi.fn(async () => undefined);
    const wsClose = vi.fn();

    let gotoImpl: (url: string) => Promise<{ status: () => number } | null> = async () => {
      if (capturedWsHandler) capturedWsHandler({ close: wsClose });
      if (capturedRouteHandler) {
        const abortNonGet = vi.fn(async () => undefined);
        await capturedRouteHandler({
          request: () => ({
            url: () => "data:text/plain,hello",
            method: () => "GET",
            headers: () => ({}),
            isNavigationRequest: () => false,
            resourceType: () => "other",
          }),
          abort: abortNonGet,
          fulfill: vi.fn(),
        });
        expect(abortNonGet).toHaveBeenCalledWith("blockedbyclient");

        const fulfillOk = vi.fn(async () => undefined);
        await capturedRouteHandler({
          request: () => ({
            url: () => "https://example.com/js",
            method: () => "GET",
            headers: () => ({ accept: "text/html", "user-agent": "spoof" }),
            isNavigationRequest: () => true,
            resourceType: () => "document",
          }),
          abort: vi.fn(),
          fulfill: fulfillOk,
        });
        expect(fulfillOk).toHaveBeenCalledWith(
          expect.objectContaining({
            status: 200,
            headers: expect.objectContaining({ "content-type": "text/html", "x-clean": "ok" }),
          }),
        );
        const passedHeaders = fulfillOk.mock.calls[0][0].headers;
        expect(passedHeaders).not.toHaveProperty("set-cookie");
        expect(passedHeaders).not.toHaveProperty("x-bad-header");
        expect(passedHeaders).not.toHaveProperty("x-array-header");
      }
      return { status: () => 200 };
    };

    vi.doMock("playwright", () => ({
      chromium: {
        launch: vi.fn(async () => ({
          newContext: vi.fn(async () => ({
            addInitScript: vi.fn(async () => undefined),
            routeWebSocket: vi.fn(async (_pattern: string, handler: WsHandler) => {
              capturedWsHandler = handler;
            }),
            route: vi.fn(async (_pattern: string, handler: RouteHandler) => {
              capturedRouteHandler = handler;
            }),
            newPage: vi.fn(async () => ({
              setExtraHTTPHeaders: vi.fn(async () => undefined),
              goto: vi.fn((url: string) => gotoImpl(url)),
              content: vi.fn(async () => "<html><body><article><p>Rendered EV news content</p></article></body></html>"),
              url: vi.fn(() => "https://example.com/js-final"),
            })),
            close: contextClose,
          })),
          close: browserClose,
        })),
      },
    }));

    const okJs = await mod.fetchWebsiteHtml("https://example.com/js", { jsRender: true });
    expect(okJs).toMatchObject({
      requestedUrl: "https://example.com/js",
      finalUrl: "https://example.com/js-final",
      statusCode: 200,
      blocked: false,
      blockedReason: null,
    });
    expect(wsClose).toHaveBeenCalledTimes(1);
    expect(browserClose).toHaveBeenCalledTimes(1);

    // Route triggers size limit error -> js_render_response_byte_budget_exceeded
    secureGetBuffer.mockRejectedValueOnce(new TestPublicHttpPolicyError("Response size limit exceeded"));
    gotoImpl = async () => {
      await capturedRouteHandler?.({
        request: () => ({
          url: () => "https://example.com/big.js",
          method: () => "GET",
          headers: () => ({}),
          isNavigationRequest: () => false,
          resourceType: () => "script",
        }),
        abort: vi.fn(async () => undefined),
        fulfill: vi.fn(),
      });
      throw new Error("aborted");
    };
    const sizeExceeded = await mod.fetchWebsiteHtml("https://example.com/js", { jsRender: true });
    expect(sizeExceeded).toMatchObject({
      html: null,
      blocked: false,
      blockedReason: "js_render_response_byte_budget_exceeded",
    });

    // Navigation route triggers robots policy error
    secureGetBuffer.mockRejectedValueOnce(new TestPublicHttpPolicyError("Blocked by robots policy"));
    gotoImpl = async () => {
      await capturedRouteHandler?.({
        request: () => ({
          url: () => "https://example.com/doc",
          method: () => "GET",
          headers: () => ({}),
          isNavigationRequest: () => true,
          resourceType: () => "document",
        }),
        abort: vi.fn(async () => undefined),
        fulfill: vi.fn(),
      });
      throw new Error("aborted");
    };
    const navRobots = await mod.fetchWebsiteHtml("https://example.com/js", { jsRender: true });
    expect(navRobots.blockedReason).toBe("robots_disallowed");

    // Navigation route triggers non-robots PublicHttpPolicyError
    secureGetBuffer.mockRejectedValueOnce(new TestPublicHttpPolicyError("Private IP denied"));
    gotoImpl = async () => {
      await capturedRouteHandler?.({
        request: () => ({
          url: () => "https://example.com/doc",
          method: () => "GET",
          headers: () => ({}),
          isNavigationRequest: () => true,
          resourceType: () => "document",
        }),
        abort: vi.fn(async () => undefined),
        fulfill: vi.fn(),
      });
      throw new Error("aborted");
    };
    const navPolicy = await mod.fetchWebsiteHtml("https://example.com/js", { jsRender: true });
    expect(navPolicy.blockedReason).toBe("js_render_navigation_policy_denied");

    // page.goto directly throws RenderedFetchBudgetExceededError
    gotoImpl = async () => {
      throw new mod.RenderedFetchBudgetExceededError("js_render_request_budget_exceeded");
    };
    const budgetErr = await mod.fetchWebsiteHtml("https://example.com/js", { jsRender: true });
    expect(budgetErr.blockedReason).toBe("js_render_request_budget_exceeded");
  });

  it("extracts URLs with protocol-relative, date inference variants, allow/sameDomain/limit, and readable text fallback/error", async () => {
    const { mod } = await loadRetrievalModule();

    const html = `
      <html><body>
        <a href="">Empty</a>
        <a href="#section">Hash</a>
        <a href="tel:+12345">Tel</a>
        <a href="data:text/plain,abc">Data</a>
        <a href="//cdn.example.com/news/2026/01/15/ev-slash">Slash Date</a>
        <a href="https://other.example.org/news/2026-02-20-offsite">Offsite</a>
        <article>
          <time datetime="2026-03-01T10:00:00Z">Mar 1</time>
          <a href="/news/dash-2026-02-20-story">Dash Date</a>
        </article>
        <li>
          <span datetime="2026-03-02"></span>
          <a href="/news/item-li">Li Datetime</a>
        </li>
        <div>
          <meta itemprop="datePublished" content="2026-03-03" />
          <a href="/news/item-meta-1">Meta 1</a>
        </div>
        <div>
          <meta property="article:published_time" content="2026-03-04T00:00:00Z" />
          <a href="/news/item-meta-2">Meta 2</a>
        </div>
        <div>
          <span>2026.04.05</span>
          <a href="/news/item-dot">Dot Date</a>
        </div>
        <div>
          <span>Jan 15, 2026</span>
          <a href="/news/item-en-1">EN 1</a>
        </div>
        <div>
          <span>15 February 2026</span>
          <a href="/news/item-en-2">EN 2</a>
        </div>
        <div>
          <span>1999-01-01</span>
          <a href="/news/item-old">Old Date</a>
        </div>
      </body></html>
    `;

    const protocolRel = mod.extractUrlsFromHtml({
      html: `<a href="//cdn.example.com/news/2026/01/15/ev-slash">Slash Date</a>`,
      baseUrl: "https://example.com/index.html",
      sameDomainOnly: false,
    });
    expect(protocolRel).toHaveLength(1);
    expect(protocolRel[0].href).toBe("https://cdn.example.com/news/2026/01/15/ev-slash");
    expect(protocolRel[0].publishedAt?.toISOString().slice(0, 10)).toBe("2026-01-15");

    const links = mod.extractUrlsFromHtml({
      html,
      baseUrl: "https://example.com/index.html",
      sameDomainOnly: true,
      allowPatterns: ["/news/"],
      limit: 7,
    });

    expect(links.length).toBe(7);
    expect(links[0].href).toBe("https://example.com/news/dash-2026-02-20-story");
    expect(links[0].publishedAt?.toISOString().slice(0, 10)).toBe("2026-02-20");
    expect(links.find((l) => l.href.endsWith("/item-li"))?.publishedAt?.toISOString().slice(0, 10)).toBe("2026-03-02");
    expect(links.find((l) => l.href.endsWith("/item-meta-1"))?.publishedAt?.toISOString().slice(0, 10)).toBe("2026-03-03");
    expect(links.find((l) => l.href.endsWith("/item-meta-2"))?.publishedAt?.toISOString().slice(0, 10)).toBe("2026-03-04");
    expect(links.find((l) => l.href.endsWith("/item-dot"))?.publishedAt?.toISOString().slice(0, 10)).toBe("2026-04-05");
    expect(links.find((l) => l.href.endsWith("/item-en-1"))?.publishedAt?.toISOString().slice(0, 10)).toBe("2026-01-15");
    expect(links.find((l) => l.href.endsWith("/item-en-2"))?.publishedAt?.toISOString().slice(0, 10)).toBe("2026-02-15");

    const oldLinks = mod.extractUrlsFromHtml({
      html: `<div><span>1999-01-01</span><a href="/news/item-old">Old</a></div>`,
      baseUrl: "https://example.com/",
    });
    expect(oldLinks[0].publishedAt).toBeNull();

    const bodyFallback = mod.extractReadableTextFromHtml("<html><body>Just body text</body></html>", "https://example.com");
    expect(bodyFallback.text).toBe("Just body text");
    expect(bodyFallback.language).toBeNull();

    const invalidDom = mod.extractReadableTextFromHtml("<p>hi</p>", "http://[::1");
    expect(invalidDom).toEqual({ text: null, language: null });
  });

  it("covers textRetrievalTool fallback and urlRetrievalTool", async () => {
    const { mod, secureGetText, resolvePublicHttpUrl } = await loadRetrievalModule({ minChars: "80", jsFallback: "true" });

    // Primary returns null html
    secureGetText.mockRejectedValueOnce(new Error("down"));
    const nullPrimary = await mod.textRetrievalTool({ query: "https://example.com/a" });
    expect(nullPrimary).toMatchObject({ response: null, blockedReason: "fetch_failed" });

    // Primary returns short text -> triggers jsRender fallback -> mock playwright returns longer content
    secureGetText.mockResolvedValueOnce({
      statusCode: 200,
      finalUrl: "https://example.com/spa",
      body: "<html><body>Loading...</body></html>",
      headers: {},
    });
    vi.doMock("playwright", () => ({
      chromium: {
        launch: vi.fn(async () => ({
          newContext: vi.fn(async () => ({
            addInitScript: vi.fn(async () => undefined),
            routeWebSocket: vi.fn(async () => undefined),
            route: vi.fn(async () => undefined),
            newPage: vi.fn(async () => ({
              setExtraHTTPHeaders: vi.fn(async () => undefined),
              goto: vi.fn(async () => ({ status: () => 200 })),
              content: vi.fn(async () => (
                "<html lang=\"tr\"><body><article><h1>Batarya</h1><p>" +
                "Yeni nesil lityum demir fosfat batarya paketi Avrupa pazarinda seri uretime geciyor." +
                "</p></article></body></html>"
              )),
              url: vi.fn(() => "https://example.com/spa-rendered"),
            })),
            close: vi.fn(async () => undefined),
          })),
          close: vi.fn(async () => undefined),
        })),
      },
    }));

    const fallbackHit = await mod.textRetrievalTool({ query: "https://example.com/spa", minChars: 80 });
    expect(fallbackHit.url).toBe("https://example.com/spa-rendered");
    expect(fallbackHit.language).toBe("tr");
    expect(fallbackHit.response).toContain("lityum demir fosfat");

    // Primary short, fallback fails preflight -> keeps primary text
    secureGetText.mockResolvedValueOnce({
      statusCode: 200,
      finalUrl: "https://example.com/short",
      body: "<html><body>Short text</body></html>",
      headers: {},
    });
    resolvePublicHttpUrl.mockRejectedValueOnce(new Error("no dns"));
    const fallbackMiss = await mod.textRetrievalTool({ query: "https://example.com/short", minChars: 80 });
    expect(fallbackMiss.response).toBe("Short text");

    // urlRetrievalTool when html is null
    secureGetText.mockRejectedValueOnce(new Error("down"));
    const emptyUrlTool = await mod.urlRetrievalTool({ query: "https://example.com/list" });
    expect(emptyUrlTool).toMatchObject({ response: [], html: null, blockedReason: "fetch_failed" });

    // urlRetrievalTool when html is present
    secureGetText.mockResolvedValueOnce({
      statusCode: 200,
      finalUrl: "https://example.com/list",
      body: "<html><body><a class='story' href='/ev/one'>EV One</a></body></html>",
      headers: {},
    });
    const okUrlTool = await mod.urlRetrievalTool({
      query: "https://example.com/list",
      selectors: ["a.story"],
      sameDomainOnly: true,
    });
    expect(okUrlTool.response).toHaveLength(1);
    expect(okUrlTool.response[0].href).toBe("https://example.com/ev/one");
  });
});

describe("newsletterRefine additional coverage", () => {
  const sampleCatalog: CitationReference[] = [
    { citation_id: "A1", article_id: 1, title: "Story One", url: "https://example.com/1" },
    { citation_id: "A2", article_id: 2, title: "Story Two", url: "https://example.com/2" },
  ];

  const baseArgs = {
    sourceLanguage: "en",
    targetLanguage: "en",
    tone: "neutral",
    contextLevel: "standard",
    userInstruction: "",
    sourceHeadline: "Daily EV News",
    sourceMarkdown: "# Daily EV News\n- [A1] Story One\n- [A2] Story Two",
    sourceText: "Daily EV News\n- [A1] Story One\n- [A2] Story Two",
    citationCatalog: sampleCatalog,
  };

  async function loadRefineWithGateway(runPromptMock?: ReturnType<typeof vi.fn>, envOverrides?: Record<string, string>) {
    vi.resetModules();
    process.env.SKIP_DOTENV_LOAD = "true";
    for (const [k, v] of Object.entries(envOverrides ?? {})) {
      process.env[k] = v;
    }
    if (runPromptMock) {
      vi.doMock("../src/services/llmGateway/index.js", () => ({
        llmGatewayService: { runPrompt: runPromptMock },
      }));
    }
    return import("../src/services/newsletterRefine.js");
  }

  it("covers ensureCitationCoverageForRefine branches for empty, full, and English missing citations", async () => {
    const mod = await loadRefineWithGateway();

    expect(mod.ensureCitationCoverageForRefine("md", "txt", [], "en")).toEqual({ markdown: "md", text: "txt" });

    const alreadyCovered = mod.ensureCitationCoverageForRefine(
      "## Top Stories\n- [A1] One\n- [A2] Two",
      "Top Stories\n- [A1] One\n- [A2] Two",
      sampleCatalog,
      "en",
    );
    expect(alreadyCovered.markdown).not.toContain("## Source Mapping");

    const enMissing = mod.ensureCitationCoverageForRefine(
      "- [A1] One",
      "- [A1] One",
      [
        { citation_id: "A1", article_id: 1, title: "One", url: "https://example.com/1" },
        { citation_id: "invalid", article_id: 2, title: "Two", url: "https://example.com/2" },
        { citation_id: "A3", article_id: 3, title: "NoUrl", url: "" },
      ],
      "en",
    );
    expect(enMissing.markdown).toContain("## Source Mapping");
    expect(enMissing.markdown).toContain("- [A2] [Two](https://example.com/2)");
    expect(enMissing.text).toContain("Source Mapping");
    expect(enMissing.text).toContain("- [A2] Two (https://example.com/2)");
    expect(enMissing.markdown).not.toContain("NoUrl");
  });

  it("covers parseRefineModelJson repair, prose extraction, missing fields, and backfill branches", async () => {
    const mod = await loadRefineWithGateway();

    expect(mod.parseRefineModelJson("   ")).toBeNull();
    expect(mod.parseRefineModelJson("[1, 2, 3]")).toBeNull();
    expect(mod.parseRefineModelJson(JSON.stringify({ headline: "   ", content_markdown: "a", content_text: "b" }))).toBeNull();
    expect(mod.parseRefineModelJson(JSON.stringify({ headline: "H", content_markdown: " ", content_text: " " }))).toBeNull();
    expect(mod.parseRefineModelJson(JSON.stringify({ headline: 123, content_markdown: "a", content_text: "b" }))).toBeNull();
    expect(mod.parseRefineModelJson("not json at all {broken")).toBeNull();

    // Preamble + raw unescaped newlines + escaped quote inside string literal
    const rawWithNewlines = [
      "Sure! Here is the JSON:",
      "{\"headline\":\"EV \\\"Update\\\"\",\"content_markdown\":\"# EV",
      "- [A1] Story\",\"content_text\":\"\"}",
      "Hope that helps.",
    ].join("\r\n");
    const repaired = mod.parseRefineModelJson(rawWithNewlines);
    expect(repaired).toEqual({
      headline: "EV \"Update\"",
      content_markdown: "# EV\n- [A1] Story",
      content_text: "# EV\n- [A1] Story",
    });

    // Empty content_markdown backfilled from content_text
    const textOnly = mod.parseRefineModelJson(JSON.stringify({
      headline: "Headline",
      content_markdown: "",
      content_text: "Plain text body",
    }));
    expect(textOnly).toEqual({
      headline: "Headline",
      content_markdown: "Plain text body",
      content_text: "Plain text body",
    });
  });

  it("builds English prompts without sourceArticles and handles provider guard errors", async () => {
    const modNone = await loadRefineWithGateway(undefined, { LLM_PROVIDER: "none" });
    const prompt = modNone.buildRefinePrompt(baseArgs);
    expect(prompt).toContain("Rewrite/translate the newsletter into English.");
    expect(prompt).toContain("User instruction:\nNone");
    expect(prompt).toContain("Source articles (ground truth summaries):\ncitation=[A1]");

    await expect(modNone.refineNewsletterVariant(baseArgs)).rejects.toThrow("LLM_PROVIDER is 'none'");

    vi.resetModules();
    vi.doMock("../src/config/env.js", () => ({
      env: {
        LLM_PROVIDER: "unsupported_provider",
        DAILY_POST_MAX_CHARACTERS: 1200,
        REQUEST_TIMEOUT_SECONDS: 5,
      },
    }));
    const modUnsupported = await import("../src/services/newsletterRefine.js");
    await expect(modUnsupported.refineNewsletterVariant(baseArgs)).rejects.toThrow(
      "Unsupported LLM provider: unsupported_provider",
    );
  });

  it("covers openai/ollama/local/xai/huggingface snapshots, retry-on-invalid-JSON, and local_repair fallback", async () => {
    const validJson = JSON.stringify({
      headline: "EV Daily",
      content_markdown: "# EV Daily\n\n## Top Stories\n- [A1] One\n- [A2] Two\n\n## Why It Matters (EV/SDV/Battery)\nWhy it matters in detail.",
      content_text: "EV Daily\n\nTop Stories\n- [A1] One\n- [A2] Two\n\nWhy It Matters (EV/SDV/Battery)\nWhy it matters in detail.",
    });

    // 1) Ollama: invalid JSON on 1st call, valid JSON on retry + policyAudit
    const runPromptOllama = vi.fn()
      .mockResolvedValueOnce({
        content: "not-json",
        provider: "ollama",
        model: "qwen3.8:latest",
        policyAudit: { allowed: true },
      })
      .mockResolvedValueOnce({
        content: validJson,
        provider: "ollama",
        model: "qwen3.8:latest",
        endpointUrl: "http://localhost:11434",
        policyAudit: { allowed: true },
      });
    const modOllama = await loadRefineWithGateway(runPromptOllama, { LLM_PROVIDER: "ollama" });
    const resOllama = await modOllama.refineNewsletterVariant(baseArgs);
    expect(runPromptOllama).toHaveBeenCalledTimes(2);
    expect(runPromptOllama.mock.calls[0][0]).toMatchObject({ provider: "ollama", format: "json", thinking: false });
    expect(resOllama.provider).toBe("ollama");
    expect(resOllama.promptSnapshot.policy_audits).toHaveLength(2);
    expect(resOllama.promptSnapshot.endpoint_url).toBe("http://localhost:11434");

    // 2) Local and xAI snapshot model coverage
    for (const prov of ["local", "xai", "openai"] as const) {
      const runPrompt = vi.fn(async () => ({
        content: validJson,
        provider: prov,
        model: `${prov}-model`,
      }));
      const mod = await loadRefineWithGateway(runPrompt, {
        LLM_PROVIDER: prov,
        OPENAI_API_KEY: "test-dummy-key",
        XAI_API_KEY: "test-dummy-key",
      });
      const res = await mod.refineNewsletterVariant(baseArgs);
      expect(res.provider).toBe(prov);
      expect(res.promptSnapshot.provider).toBe(prov);
    }

    // 3) Both attempts return invalid JSON -> local_repair fallback (EN)
    const runPromptInvalid = vi.fn(async () => ({
      content: "still invalid",
      provider: "openai",
      model: "gpt-4o-mini",
      policyAudit: { allowed: true },
    }));
    const modRepairEn = await loadRefineWithGateway(runPromptInvalid, {
      LLM_PROVIDER: "openai",
      OPENAI_API_KEY: "test-dummy-key",
    });
    const repairedEn = await modRepairEn.refineNewsletterVariant({
      ...baseArgs,
      sourceHeadline: "",
    });
    expect(repairedEn.provider).toBe("local_repair");
    expect(repairedEn.headline).toBe("Daily EV Briefing");
    expect(repairedEn.promptSnapshot.error_summary).toContain("did not return valid JSON");

    // 4) Oversized summary triggers validateRefineOutput failure after repair -> local_repair fallback (TR)
    const longSummary = "x".repeat(2100);
    const runPromptLong = vi.fn(async () => ({
      content: validJson,
      provider: "huggingface",
      model: "hf-model",
    }));
    const modRepairTr = await loadRefineWithGateway(runPromptLong, {
      LLM_PROVIDER: "huggingface",
      HUGGINGFACE_API_KEY: "test-dummy-key",
      OPENAI_API_KEY: "",
    });
    const repairedTr = await modRepairTr.refineNewsletterVariant({
      ...baseArgs,
      targetLanguage: "tr",
      sourceHeadline: "",
      sourceArticles: [{ citation_id: "A1", title: "T1", url: "https://example.com/1", summary: longSummary }],
    });
    expect(repairedTr.provider).toBe("local_repair");
    expect(repairedTr.headline).toBe("Gunluk EV Bulteni");
    expect(repairedTr.promptSnapshot.error_summary).toContain("failed validation after repair");
  });
});
