import Parser from "rss-parser";
import { loadHtmlDocument } from "../../infrastructure/html/htmlDocumentParser.js";
import { env } from "../../config/env.js";
import type { ConnectorResult } from "../../types/domain.js";
import { SCRAPER_HTTP_RETRY_POLICY, secureGetText } from "../../infrastructure/http/publicHttpClient.js";
import { RobotsService } from "../../infrastructure/robots/robotsService.js";

const parser = new Parser({
  timeout: env.REQUEST_TIMEOUT_SECONDS * 1000,
  headers: {
    "User-Agent": env.USER_AGENT,
  },
});
const robotsService = new RobotsService({
  userAgent: env.USER_AGENT,
  timeoutMs: env.REQUEST_TIMEOUT_SECONDS * 1000,
});

function isInsideEvsMachineFeed(feedUrl: string): boolean {
  try {
    const parsed = new URL(String(feedUrl || "").trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    return host === "insideevs.com" && parsed.pathname === "/rss/articles/all/";
  } catch {
    return false;
  }
}

export function canonicalizeKnownRssUrl(rawUrl: string): string {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const pathname = parsed.pathname;

    // InsideEVs root RSS URL serves an HTML directory page that can contain
    // malformed entities for XML parsers. The canonical machine-feed URL is
    // /rss/articles/all/.
    if (host === "insideevs.com" && (pathname === "/rss" || pathname === "/rss/")) {
      parsed.pathname = "/rss/articles/all/";
      parsed.search = "";
      parsed.hash = "";
      return parsed.toString();
    }

    return parsed.toString();
  } catch {
    return String(rawUrl || "").trim();
  }
}

function sanitizeXmlForParser(xml: string): string {
  return xml
    .replace(/^\uFEFF/, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&(?!(?:#\d+|#x[0-9A-Fa-f]+|[A-Za-z][A-Za-z0-9]+);)/g, "&amp;");
}

function isRecoverableEntityParseError(error: unknown): boolean {
  return /invalid character in entity name/i.test(String(error ?? ""));
}

function looksLikeHtml(payload: string, contentType?: string): boolean {
  if ((contentType ?? "").toLowerCase().includes("text/html")) return true;
  const probe = payload.slice(0, 512).toLowerCase();
  return probe.includes("<!doctype html") || probe.includes("<html");
}

export function discoverFeedCandidatesFromHtml(html: string, baseUrl: string): string[] {
  const $ = loadHtmlDocument(html);
  const discovered = new Set<string>();
  const addCandidate = (href?: string) => {
    if (!href) return;
    try {
      const resolved = new URL(href, baseUrl).toString();
      discovered.add(resolved);
    } catch {
      // Ignore malformed candidate links
    }
  };

  $("link[rel='alternate'][type*='rss'], link[rel='alternate'][type*='atom']").each((_, element) => {
    addCandidate($(element).attr("href"));
  });

  $("a[href]").each((_, element) => {
    const href = $(element).attr("href");
    if (!href) return;
    if (/(^|\/)(rss|feed)(\/|$)|\.xml($|\?)/i.test(href)) {
      addCandidate(href);
    }
  });

  const rank = (candidate: string): number => {
    if (candidate.includes("/rss/articles/all/")) return 100;
    if (candidate.includes("/rss/news/all/")) return 95;
    if (candidate.includes("/rss/articles/")) return 90;
    if (candidate.includes("/rss/")) return 80;
    if (candidate.includes("/feed")) return 70;
    return 10;
  };

  return [...discovered]
    .sort((a, b) => rank(b) - rank(a))
    .slice(0, 8);
}

export function boundedRssItems<T extends { isoDate?: string; pubDate?: string }>(items: T[], rawLimit: unknown): T[] {
  if (rawLimit == null || String(rawLimit).trim() === "") return items;
  const parsedLimit = Number(rawLimit);
  const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(500, Math.floor(parsedLimit))) : 200;
  return items
    .map((item, index) => ({ item, index, timestamp: Date.parse(String(item.isoDate ?? item.pubDate ?? "")) }))
    .sort((left, right) => {
      const leftTime = Number.isFinite(left.timestamp) ? left.timestamp : Number.NEGATIVE_INFINITY;
      const rightTime = Number.isFinite(right.timestamp) ? right.timestamp : Number.NEGATIVE_INFINITY;
      return rightTime - leftTime || left.index - right.index;
    })
    .slice(0, limit)
    .map(({ item }) => item);
}

function toRecords(feed: Awaited<ReturnType<typeof parser.parseString>>, sourceName: string, itemLimit?: unknown) {
  return boundedRssItems(feed.items ?? [], itemLimit)
    .map((entry) => ({
      externalId: entry.id ?? entry.link,
      title: entry.title ?? "Untitled",
      url: entry.link ?? "",
      publishedAt: entry.isoDate ? new Date(entry.isoDate) : undefined,
      author: entry.creator ?? entry.author,
      summary: entry.contentSnippet ?? entry.content,
      payload: { sourceName },
    }))
    .filter((item) => item.url.length > 0);
}

export async function parseRssPayload(payload: string, sourceName: string, itemLimit?: unknown) {
  const feed = await parser.parseString(sanitizeXmlForParser(payload));
  return toRecords(feed, sourceName, itemLimit);
}

async function fetchFeedPayload(url: string) {
  const response = await secureGetText({
    url,
    timeoutMs: env.REQUEST_TIMEOUT_SECONDS * 1000,
    maxRedirects: 5,
    maxBytes: 5_000_000,
    authorizeUrl: async (targetUrl) => {
      const decision = await robotsService.canFetch(targetUrl);
      return { allowed: decision.allowed, reason: decision.allowed ? null : "robots_disallowed" };
    },
    retryPolicy: SCRAPER_HTTP_RETRY_POLICY,
    headers: {
      "User-Agent": env.USER_AGENT,
      Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
    },
  });
  return { payload: response.body, contentTypeHeader: response.contentType, finalUrl: response.finalUrl };
}

export async function fetchRss(
  sourceConfig: Record<string, unknown>,
  sourceName: string,
): Promise<ConnectorResult> {
  const configuredUrl = String(sourceConfig.url ?? "").trim();
  if (!configuredUrl) {
    return { records: [], warnings: [], errors: ["Missing RSS URL"] };
  }
  const url = canonicalizeKnownRssUrl(configuredUrl);
  const baseConfigUpdates = url !== configuredUrl ? { url } : undefined;

  try {
    const { payload, contentTypeHeader, finalUrl } = await fetchFeedPayload(url);
    if (looksLikeHtml(payload, contentTypeHeader)) {
      const candidates = discoverFeedCandidatesFromHtml(payload, finalUrl);
      for (const candidateUrl of candidates) {
        try {
          const candidate = await fetchFeedPayload(candidateUrl);
          return {
            records: await parseRssPayload(candidate.payload, sourceName, sourceConfig.itemLimit),
            warnings: [`RSS fallback used discovered feed URL: ${candidateUrl}`],
            errors: [],
            sourceConfigUpdates: { ...(baseConfigUpdates ?? {}), url: candidateUrl },
          };
        } catch {
          // Try the next discovered public feed endpoint.
        }
      }
      throw new Error("HTML endpoint did not expose a readable RSS/Atom feed");
    }
    return {
      records: await parseRssPayload(payload, sourceName, sourceConfig.itemLimit),
      warnings: [],
      errors: [],
      sourceConfigUpdates: baseConfigUpdates,
    };
  } catch (error) {
    const detail = isInsideEvsMachineFeed(url) && isRecoverableEntityParseError(error)
      ? "feed XML remained malformed after sanitization"
      : String(error);
    return { records: [], warnings: [], errors: [`RSS fetch failed for ${sourceName}: ${detail}`] };
  }
}
