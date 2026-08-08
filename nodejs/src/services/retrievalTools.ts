import * as cheerio from "cheerio";
import { Readability } from "@mozilla/readability";
import { JSDOM } from "jsdom";
import { env } from "../config/env.js";
import { canonicalDomain, normalizeUrl } from "../utils/url.js";
import { resolvePublicHttpUrl, secureGetText } from "../infrastructure/http/publicHttpClient.js";

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RetrievedLink {
  href: string;
  title: string | null;
  publishedAt: Date | null;
}

export interface WebsiteFetchResult {
  requestedUrl: string;
  finalUrl: string;
  html: string | null;
  statusCode: number | null;
  blocked: boolean;
  blockedReason: string | null;
}

const BLOCK_STATUS = new Set([401, 403, 429, 451, 503]);
// NOTE: Block detection must avoid false-positives.
// For example, many legitimate pages contain strings like `cdnjs.cloudflare.com`.
const STRONG_BLOCK_PATTERNS: Array<{ key: string; regex: RegExp }> = [
  // Cloudflare challenges / Turnstile
  { key: "cf_challenge_platform", regex: /\/cdn-cgi\/challenge-platform\//i },
  { key: "cf_challenge_form", regex: /id=["']challenge-form["']/i },
  { key: "cf_browser_verification", regex: /cf-browser-verification/i },
  { key: "cf_turnstile", regex: /\bturnstile\b|cf-turnstile/i },
  { key: "cf_just_a_moment", regex: /<title>\s*just a moment\.\.\.\s*<\/title>/i },
  { key: "cf_checking_browser", regex: /checking your browser before accessing/i },
  { key: "cf_attention_required", regex: /attention required!\s*\|\s*cloudflare/i },

  // Generic WAF / bot pages
  { key: "verify_human", regex: /verify you are human/i },
  { key: "unusual_traffic", regex: /unusual traffic/i },
  { key: "automated_requests", regex: /automated requests/i },
];

const WEAK_BLOCK_PATTERNS: Array<{ key: string; regex: RegExp }> = [
  // Require >= 2 weak hits to avoid matching legitimate article content.
  { key: "access_denied", regex: /access denied/i },
  { key: "forbidden", regex: /\bforbidden\b/i },
  { key: "temporarily_blocked", regex: /temporarily blocked/i },
  { key: "captcha", regex: /\bcaptcha\b/i },
  { key: "recaptcha", regex: /recaptcha/i },
  { key: "hcaptcha", regex: /hcaptcha/i },
  { key: "bot_protection", regex: /bot protection/i },
];

// Per-host polite throttling (helps reduce rate limiting / WAF blocks).
// This is intentionally simple and in-memory: local-first, single-process.
const hostThrottle = new Map<string, { chain: Promise<void>; lastStartedAt: number }>();

async function scheduleForHost<T>(url: string, work: () => Promise<T>): Promise<T> {
  let host = "";
  try {
    host = new URL(url).host;
  } catch {
    host = "";
  }

  const minDelayMs = Math.max(0, env.REQUEST_RATE_LIMIT_SECONDS) * 1000;
  if (!host || minDelayMs <= 0) {
    return await work();
  }

  const entry = hostThrottle.get(host) ?? { chain: Promise.resolve(), lastStartedAt: 0 };
  const scheduled = entry.chain.then(async () => {
    const now = Date.now();
    const waitMs = Math.max(0, entry.lastStartedAt + minDelayMs - now);
    if (waitMs > 0) {
      await delay(waitMs);
    }
    entry.lastStartedAt = Date.now();
    return await work();
  });

  // Keep the chain alive even if `work()` throws.
  entry.chain = scheduled.then(
    () => undefined,
    () => undefined,
  );
  hostThrottle.set(host, entry);

  return await scheduled;
}

function looksBlocked(statusCode: number | null, html: string | null): { blocked: boolean; reason: string | null } {
  if (statusCode !== null && BLOCK_STATUS.has(statusCode)) {
    return { blocked: true, reason: `status:${statusCode}` };
  }

  if (!html) {
    return { blocked: false, reason: null };
  }

  const probe = html.slice(0, 40_000);
  for (const pattern of STRONG_BLOCK_PATTERNS) {
    if (pattern.regex.test(probe)) {
      return { blocked: true, reason: `pattern:${pattern.key}` };
    }
  }

  let weakHits = 0;
  const weakKeys: string[] = [];
  for (const pattern of WEAK_BLOCK_PATTERNS) {
    if (pattern.regex.test(probe)) {
      weakHits += 1;
      weakKeys.push(pattern.key);
      if (weakHits >= 2) {
        return { blocked: true, reason: `pattern:${weakKeys.join("+")}` };
      }
    }
  }

  return { blocked: false, reason: null };
}

export function normalizeDomainInput(raw: string): string | null {
  const value = String(raw || "").trim();
  if (!value) {
    return null;
  }
  const enriched = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  try {
    return new URL(enriched).toString();
  } catch {
    return null;
  }
}

function toAbsoluteUrl(rawHref: string, baseUrl: string): string | null {
  const href = String(rawHref || "").trim();
  if (!href) return null;
  if (href.startsWith("#")) return null;
  if (/^(javascript|mailto|tel|data):/i.test(href)) return null;

  try {
    if (href.startsWith("//")) {
      const protocol = new URL(baseUrl).protocol || "https:";
      return new URL(`${protocol}${href}`).toString();
    }
    return new URL(href, baseUrl).toString();
  } catch {
    return null;
  }
}

function toUtcDateParts(year: number, month: number, day: number): Date | null {
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  if (year < 2000 || year > 2100) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  return new Date(Date.UTC(year, month - 1, day));
}

function parseDateFromUrl(url: string): Date | null {
  try {
    const parsed = new URL(url);
    const pathAndQuery = `${parsed.pathname}${parsed.search}`.toLowerCase();

    // Common news URL patterns:
    // - /2026/01/15/...
    // - /2026-01-15-...
    // - ?date=2026-01-15
    const slash = /\/(20\d{2})\/(0[1-9]|1[0-2])\/(0[1-9]|[12]\d|3[01])\b/;
    const dash = /\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/;

    let match = pathAndQuery.match(slash);
    if (!match) match = pathAndQuery.match(dash);
    if (!match) return null;

    return toUtcDateParts(Number(match[1]), Number(match[2]), Number(match[3]));
  } catch {
    return null;
  }
}

function parseDateFromText(raw: string): Date | null {
  const text = String(raw || "").replace(/\s+/g, " ").trim();
  if (!text) return null;

  // ISO-ish numeric dates: 2026.01.15 or 2026/01/15
  const numeric = /\b(20\d{2})[./-](1[0-2]|0?[1-9])[./-](3[01]|[12]\d|0?[1-9])\b/;
  const numericMatch = text.match(numeric);
  if (numericMatch) {
    return toUtcDateParts(Number(numericMatch[1]), Number(numericMatch[2]), Number(numericMatch[3]));
  }

  // Chinese date formats: 2026年2月16日 / 2026 年 02 月 16 日
  const zh = /(20\d{2})\s*年\s*(1[0-2]|0?[1-9])\s*月\s*(3[01]|[12]\d|0?[1-9])\s*日/;
  const zhMatch = text.match(zh);
  if (zhMatch) {
    return toUtcDateParts(Number(zhMatch[1]), Number(zhMatch[2]), Number(zhMatch[3]));
  }

  // English month formats: Jan 15, 2026 / 15 Jan 2026
  const monthMap: Record<string, number> = {
    jan: 1,
    january: 1,
    feb: 2,
    february: 2,
    mar: 3,
    march: 3,
    apr: 4,
    april: 4,
    may: 5,
    jun: 6,
    june: 6,
    jul: 7,
    july: 7,
    aug: 8,
    august: 8,
    sep: 9,
    sept: 9,
    september: 9,
    oct: 10,
    october: 10,
    nov: 11,
    november: 11,
    dec: 12,
    december: 12,
  };

  const m1 = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t)?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2}),\s*(20\d{2})\b/i;
  const m1Match = text.match(m1);
  if (m1Match) {
    const month = monthMap[m1Match[1].toLowerCase()] ?? 0;
    return toUtcDateParts(Number(m1Match[3]), month, Number(m1Match[2]));
  }

  const m2 = /\b(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t)?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(20\d{2})\b/i;
  const m2Match = text.match(m2);
  if (m2Match) {
    const month = monthMap[m2Match[2].toLowerCase()] ?? 0;
    return toUtcDateParts(Number(m2Match[3]), month, Number(m2Match[1]));
  }

  return null;
}

function inferPublishedAt(args: { normalizedUrl: string; $: cheerio.CheerioAPI; node: any }): Date | null {
  // #1 URL pattern
  const fromUrl = parseDateFromUrl(args.normalizedUrl);
  if (fromUrl) return fromUrl;

  // #2 Structured time tags near the link
  try {
    // Prefer a "card-like" container instead of the nearest arbitrary div.
    const articleContainer = args.$(args.node).closest("article");
    const liContainer = args.$(args.node).closest("li");
    const divContainer = args.$(args.node).closest("div");
    const container = articleContainer.length ? articleContainer : liContainer.length ? liContainer : divContainer;
    const datetime =
      container.find("time[datetime]").first().attr("datetime") ??
      container.find("[datetime]").first().attr("datetime") ??
      null;
    if (datetime) {
      const parsed = new Date(datetime);
      if (Number.isFinite(parsed.getTime())) return parsed;
    }

    const content =
      container.find("meta[itemprop='datePublished']").first().attr("content") ??
      container.find("meta[property='article:published_time']").first().attr("content") ??
      null;
    if (content) {
      const parsed = new Date(content);
      if (Number.isFinite(parsed.getTime())) return parsed;
    }

    // #3 Best-effort text parsing (list cards often contain "Jan 15, 2026")
    const text = container.text();
    const fromText = parseDateFromText(text);
    if (fromText) return fromText;
  } catch {
    // ignore
  }

  return null;
}

export async function fetchWebsiteHtml(
  requestedUrl: string,
  options?: {
    jsRender?: boolean;
    timeoutMs?: number;
  },
): Promise<WebsiteFetchResult> {
  const normalized = normalizeDomainInput(requestedUrl);
  if (!normalized) {
    return {
      requestedUrl,
      finalUrl: requestedUrl,
      html: null,
      statusCode: null,
      blocked: false,
      blockedReason: "invalid_url",
    };
  }

  const timeoutMs = options?.timeoutMs ?? env.REQUEST_TIMEOUT_SECONDS * 1000;
  const jsRender = Boolean(options?.jsRender);
  const headers = {
    "User-Agent": env.USER_AGENT,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
  };

  if (jsRender) {
    try {
      await resolvePublicHttpUrl(normalized);
      const { chromium } = await import("playwright");
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage({ userAgent: env.USER_AGENT });
        await page.route("**/*", async (route) => {
          try {
            await resolvePublicHttpUrl(route.request().url());
            await route.continue();
          } catch {
            await route.abort("blockedbyclient");
          }
        });
        await page.setExtraHTTPHeaders({ "Accept-Language": headers["Accept-Language"] });
        return await scheduleForHost(normalized, async () => {
          const response = await page.goto(normalized, { waitUntil: "networkidle", timeout: timeoutMs });
          const html = await page.content();
          const finalUrl = page.url() || normalized;
          const statusCode = response?.status?.() ?? 200;
          const blocked = looksBlocked(statusCode, html);
          return {
            requestedUrl: normalized,
            finalUrl,
            html,
            statusCode,
            blocked: blocked.blocked,
            blockedReason: blocked.reason,
          };
        });
      } finally {
        await browser.close();
      }
    } catch {
      return {
        requestedUrl: normalized,
        finalUrl: normalized,
        html: null,
        statusCode: null,
        blocked: false,
        blockedReason: "js_render_failed",
      };
    }
  }

  try {
    return await scheduleForHost(normalized, async () => {
      const response = await secureGetText({
        url: normalized,
        timeoutMs,
        headers,
        maxRedirects: 5,
        maxBytes: 5_000_000,
      });

      const html = response.body;
      const finalUrl = response.finalUrl;
      const blocked = looksBlocked(response.statusCode, html);
      return {
        requestedUrl: normalized,
        finalUrl,
        html,
        statusCode: response.statusCode,
        blocked: blocked.blocked,
        blockedReason: blocked.reason,
      };
    });
  } catch {
    return {
      requestedUrl: normalized,
      finalUrl: normalized,
      html: null,
      statusCode: null,
      blocked: false,
      blockedReason: "fetch_failed",
    };
  }
}

export function extractUrlsFromHtml(args: {
  html: string;
  baseUrl: string;
  selectors?: string[];
  sameDomainOnly?: boolean;
  allowPatterns?: string[];
  denyPatterns?: string[];
  limit?: number;
}): RetrievedLink[] {
  const $ = cheerio.load(args.html);
  const selectors = args.selectors && args.selectors.length > 0 ? args.selectors : ["a[href]"];
  const allow = (args.allowPatterns ?? []).map((value) => value.toLowerCase());
  const deny = (args.denyPatterns ?? []).map((value) => value.toLowerCase());
  const limit = Math.max(1, Math.min(args.limit ?? 100, 1000));
  const baseDomain = canonicalDomain(args.baseUrl);

  const output: RetrievedLink[] = [];
  const seen = new Set<string>();

  for (const selector of selectors) {
    const nodes = $(selector).toArray();
    for (const node of nodes) {
      const hrefRaw = ($(node).attr("href") ?? "").trim();
      const title = ($(node).text() || "").trim() || null;
      const absolute = toAbsoluteUrl(hrefRaw, args.baseUrl);
      if (!absolute) continue;

      const normalized = normalizeUrl(absolute);
      const lowered = normalized.toLowerCase();
      if (deny.some((pattern) => lowered.includes(pattern))) continue;
      if (allow.length > 0 && !allow.some((pattern) => lowered.includes(pattern))) continue;
      if (args.sameDomainOnly && baseDomain && canonicalDomain(normalized) !== baseDomain) continue;
      if (seen.has(normalized)) continue;

      seen.add(normalized);
      output.push({ href: normalized, title, publishedAt: inferPublishedAt({ normalizedUrl: normalized, $, node }) });
      if (output.length >= limit) {
        return output;
      }
    }
  }

  return output;
}

export function extractReadableTextFromHtml(html: string, url: string): { text: string | null; language: string | null } {
  try {
    const dom = new JSDOM(html, { url });
    const reader = new Readability(dom.window.document);
    const article = reader.parse();

    const text = article?.textContent?.trim() || dom.window.document.body?.textContent?.trim() || null;
    const language = (dom.window.document.documentElement.lang || "").trim() || null;
    return { text, language };
  } catch {
    return { text: null, language: null };
  }
}

export async function textRetrievalTool(args: {
  query: string;
  jsRender?: boolean;
  allowJsRenderFallback?: boolean;
  minChars?: number;
}): Promise<{
  response: string | null;
  url: string;
  language: string | null;
  blocked: boolean;
  blockedReason: string | null;
}> {
  const minChars = Number.isFinite(args.minChars) ? Math.max(0, Number(args.minChars)) : env.EXTRACTION_MIN_CHARS;
  const allowFallback =
    args.allowJsRenderFallback !== undefined ? Boolean(args.allowJsRenderFallback) : env.EXTRACTION_JS_RENDER_FALLBACK;

  const primary = await fetchWebsiteHtml(args.query, { jsRender: args.jsRender });
  if (!primary.html) {
    return {
      response: null,
      url: primary.finalUrl,
      language: null,
      blocked: primary.blocked,
      blockedReason: primary.blockedReason,
    };
  }

  const primaryReadable = extractReadableTextFromHtml(primary.html, primary.finalUrl);
  const primaryText = primaryReadable.text;

  // If the server blocks non-browser requests (common for WAFs), a Playwright retry
  // might still succeed. This is not a bypass attempt: we still detect challenges
  // and respect "blocked" responses.
  const blockedByStatus = primary.blocked && String(primary.blockedReason || "").startsWith("status:");
  if (allowFallback && !args.jsRender && blockedByStatus) {
    const fallback = await fetchWebsiteHtml(args.query, { jsRender: true });
    if (fallback.html && !fallback.blocked) {
      const fallbackReadable = extractReadableTextFromHtml(fallback.html, fallback.finalUrl);
      const fallbackText = fallbackReadable.text;
      const threshold = Math.max(400, Math.floor(minChars * 0.6));
      if (fallbackText && fallbackText.length >= threshold && fallbackText.length > (primaryText?.length ?? 0)) {
        return {
          response: fallbackText,
          url: fallback.finalUrl,
          language: fallbackReadable.language,
          blocked: fallback.blocked,
          blockedReason: fallback.blockedReason,
        };
      }
    }
  }

  // Some sites are JS-rendered; if extraction is too short, retry with Playwright.
  if (allowFallback && !args.jsRender && !primary.blocked && (!primaryText || primaryText.length < minChars)) {
    const fallback = await fetchWebsiteHtml(args.query, { jsRender: true });
    if (fallback.html && !fallback.blocked) {
      const fallbackReadable = extractReadableTextFromHtml(fallback.html, fallback.finalUrl);
      const fallbackText = fallbackReadable.text;
      if (fallbackText && fallbackText.length > (primaryText?.length ?? 0)) {
        return {
          response: fallbackText,
          url: fallback.finalUrl,
          language: fallbackReadable.language,
          blocked: fallback.blocked,
          blockedReason: fallback.blockedReason,
        };
      }
    }
  }

  return {
    response: primaryText,
    url: primary.finalUrl,
    language: primaryReadable.language,
    blocked: primary.blocked,
    blockedReason: primary.blockedReason,
  };
}

export async function urlRetrievalTool(args: {
  query: string;
  selectors?: string[];
  jsRender?: boolean;
  sameDomainOnly?: boolean;
  allowPatterns?: string[];
  denyPatterns?: string[];
  limit?: number;
}): Promise<{
  response: RetrievedLink[];
  url: string;
  html: string | null;
  blocked: boolean;
  blockedReason: string | null;
}> {
  const fetched = await fetchWebsiteHtml(args.query, { jsRender: args.jsRender });
  if (!fetched.html) {
    return {
      response: [],
      url: fetched.finalUrl,
      html: fetched.html,
      blocked: fetched.blocked,
      blockedReason: fetched.blockedReason,
    };
  }

  const links = extractUrlsFromHtml({
    html: fetched.html,
    baseUrl: fetched.finalUrl,
    selectors: args.selectors,
    sameDomainOnly: args.sameDomainOnly,
    allowPatterns: args.allowPatterns,
    denyPatterns: args.denyPatterns,
    limit: args.limit,
  });
  return {
    response: links,
    url: fetched.finalUrl,
    html: fetched.html,
    blocked: fetched.blocked,
    blockedReason: fetched.blockedReason,
  };
}
