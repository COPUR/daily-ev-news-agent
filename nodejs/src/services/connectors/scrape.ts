import type { ConnectorResult } from "../../types/domain.js";
import { env } from "../../config/env.js";
import { loadHtmlDocument } from "../../infrastructure/html/htmlDocumentParser.js";
import { extractUrlsFromHtml, fetchWebsiteHtml, urlRetrievalTool } from "../retrievalTools.js";
import { discoverFeedCandidatesFromHtml, fetchRss } from "./rss.js";
import { ingestionWindowBoundsUtc, ingestionWindowUtc, isPaginationLikeTitle, isPaginationLikeUrl } from "../newsDatePolicy.js";
import { RobotsService } from "../../infrastructure/robots/robotsService.js";

export interface OutOfRangeEarlyStopState {
  // We only start counting out-of-range streaks after seeing at least one item
  // in (or newer than) the ingestion window. This avoids pinned/featured older
  // items at the top of list pages triggering premature early-stop.
  sawInOrAfterWindowStart: boolean;
  outOfRangeStreak: number;
  stopped: boolean;
}

export function updateOutOfRangeEarlyStopState(args: {
  state: OutOfRangeEarlyStopState;
  publishedAtEpochMs: number;
  windowStartEpochMs: number;
  threshold: number;
}): OutOfRangeEarlyStopState {
  const { state, publishedAtEpochMs, windowStartEpochMs, threshold } = args;
  if (state.stopped) return state;
  if (!Number.isFinite(publishedAtEpochMs) || !Number.isFinite(windowStartEpochMs)) return state;

  let sawInOrAfterWindowStart = state.sawInOrAfterWindowStart;
  let outOfRangeStreak = state.outOfRangeStreak;

  if (publishedAtEpochMs >= windowStartEpochMs) {
    sawInOrAfterWindowStart = true;
    outOfRangeStreak = 0;
  } else if (sawInOrAfterWindowStart) {
    outOfRangeStreak += 1;
  } else {
    // Ignore older-than-window items until we see something in-window (or newer).
    outOfRangeStreak = 0;
  }

  const stopped = threshold > 0 && sawInOrAfterWindowStart && outOfRangeStreak >= threshold;
  return { sawInOrAfterWindowStart, outOfRangeStreak, stopped };
}

export function expandListUrlTemplates(listUrls: string[], now: Date, lookbackDays: number): string[] {
  const output = new Set<string>();
  for (const rawUrl of listUrls) {
    if (!rawUrl.includes("{YYYYMM}")) {
      output.add(rawUrl);
      continue;
    }
    const oldest = new Date(now.getTime() - Math.max(0, lookbackDays) * 24 * 60 * 60 * 1000);
    const cursor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const oldestMonth = Date.UTC(oldest.getUTCFullYear(), oldest.getUTCMonth(), 1);
    while (cursor.getTime() >= oldestMonth && output.size < 3) {
      const month = String(cursor.getUTCMonth() + 1).padStart(2, "0");
      output.add(rawUrl.replaceAll("{YYYYMM}", `${cursor.getUTCFullYear()}${month}`));
      cursor.setUTCMonth(cursor.getUTCMonth() - 1);
    }
  }
  return [...output];
}

function parsePublishedCandidate(raw: string): Date | null {
  const value = String(raw || "").trim();
  if (!value) return null;

  // If a timezone is explicitly present, preserve that absolute instant.
  // (Examples: +14:00, -12:00, Z, GMT, UTC)
  const hasExplicitTimezone =
    /(?:[zZ]|[+\-](?:2[0-3]|[01]\d):?[0-5]\d)\s*$/.test(value) ||
    /\b(?:gmt|utc)\b/i.test(value);
  if (hasExplicitTimezone) {
    const parsedWithTimezone = new Date(value);
    if (Number.isFinite(parsedWithTimezone.getTime())) return parsedWithTimezone;
  }

  // Robust numeric parser for: 2026-02-12 18:04:01, 2026/02/12, 2026年2月12日
  const numeric = value.match(
    /\b(20\d{2})\s*[./\-/年]\s*(1[0-2]|0?[1-9])\s*[./\-/月]\s*(3[01]|[12]\d|0?[1-9])(?:\s*日)?(?:[T\s]+([01]?\d|2[0-3]):([0-5]?\d)(?::([0-5]?\d))?)?/i,
  );
  if (numeric) {
    const year = Number(numeric[1]);
    const month = Number(numeric[2]);
    const day = Number(numeric[3]);
    const hour = Number(numeric[4] ?? 0);
    const minute = Number(numeric[5] ?? 0);
    const second = Number(numeric[6] ?? 0);
    if (year >= 2000 && year <= 2100) {
      return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    }
  }

  const parsed = new Date(value);
  if (Number.isFinite(parsed.getTime())) return parsed;
  return null;
}

const robotsService = new RobotsService({
  userAgent: env.USER_AGENT,
  timeoutMs: env.REQUEST_TIMEOUT_SECONDS * 1000,
});

async function canFetch(url: string): Promise<boolean> {
  return (await robotsService.canFetch(url)).allowed;
}

export function parsePublishedAtFromArticleHtml(html: string, finalUrl: string): Date | null {
  try {
    const $ = loadHtmlDocument(html);
    const candidates = [
      $("meta[property='article:published_time']").attr("content"),
      $("meta[property='og:published_time']").attr("content"),
      $("meta[name='pubdate']").attr("content"),
      $("meta[name='publishdate']").attr("content"),
      $("meta[name='date']").attr("content"),
      $("meta[itemprop='datePublished']").attr("content"),
      $("time[datetime]").first().attr("datetime"),
      $("meta[property='article:modified_time']").attr("content"),
    ].filter(Boolean) as string[];

    for (const candidate of candidates) {
      const parsed = parsePublishedCandidate(candidate);
      if (parsed) return parsed;
    }

    // JSON-in-script fallbacks (common in modern SPAs and Autohome pages).
    const probe = html.slice(0, 350_000);
    const embeddedPatterns = [
      /"publishDate"\s*:\s*"([^"]+)"/gi,
      /"publishTime"\s*:\s*"([^"]+)"/gi,
      /"publishedAt"\s*:\s*"([^"]+)"/gi,
      /"datePublished"\s*:\s*"([^"]+)"/gi,
    ];
    for (const pattern of embeddedPatterns) {
      for (const match of probe.matchAll(pattern)) {
        const parsed = parsePublishedCandidate(String(match[1] || ""));
        if (parsed) return parsed;
      }
    }

    // If meta tags are missing, try parsing dates from the URL (YYYY/MM/DD or YYYY-MM-DD).
    const urlText = finalUrl.toLowerCase();
    const match =
      urlText.match(/\/(20\d{2})\/(0[1-9]|1[0-2])\/(0[1-9]|[12]\d|3[01])\b/) ??
      urlText.match(/\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/);
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      if (year >= 2000 && year <= 2100) {
        return new Date(Date.UTC(year, month - 1, day));
      }
    }
  } catch {
    // ignore
  }

  return null;
}

function parseTitleFromArticleHtml(html: string): string | null {
  try {
    const $ = loadHtmlDocument(html);
    const candidates = [
      $("meta[property='og:title']").attr("content"),
      $("meta[name='title']").attr("content"),
      $("title").first().text(),
      $("h1").first().text(),
    ]
      .map((value) => String(value || "").trim())
      .filter(Boolean);

    for (const candidate of candidates) {
      const cleaned = candidate
        .replace(/\s*[_\-|]\s*汽车之家\s*$/i, "")
        .replace(/\s*[-|]\s*Autohome\s*$/i, "")
        .trim();
      if (cleaned.length >= 4) return cleaned;
    }
  } catch {
    // ignore
  }
  return null;
}

async function resolvePublishedAtFromArticleUrl(args: { url: string; jsRender?: boolean }): Promise<{
  publishedAt: Date | null;
  title: string | null;
  blocked: boolean;
  blockedReason: string | null;
  finalUrl: string;
}> {
  const fetched = await fetchWebsiteHtml(args.url, { jsRender: args.jsRender });
  if (!fetched.html) {
    return {
      publishedAt: null,
      title: null,
      blocked: fetched.blocked,
      blockedReason: fetched.blockedReason,
      finalUrl: fetched.finalUrl,
    };
  }
  return {
    publishedAt: parsePublishedAtFromArticleHtml(fetched.html, fetched.finalUrl),
    title: parseTitleFromArticleHtml(fetched.html),
    blocked: fetched.blocked,
    blockedReason: fetched.blockedReason,
    finalUrl: fetched.finalUrl,
  };
}

export interface FetchScrapeDeps {
  canFetch?: (url: string) => Promise<boolean>;
  retrieveUrls?: typeof urlRetrievalTool;
  fetchRssFn?: typeof fetchRss;
}

export async function fetchScrape(
  sourceConfig: Record<string, unknown>,
  sourceName: string,
  deps?: FetchScrapeDeps,
): Promise<ConnectorResult> {
  const checkCanFetch = deps?.canFetch ?? canFetch;
  const retrieveUrls = deps?.retrieveUrls ?? urlRetrievalTool;
  const runFetchRss = deps?.fetchRssFn ?? fetchRss;
  const configuredListUrls = Array.isArray(sourceConfig.listUrls) ? sourceConfig.listUrls.map(String) : [];
  const selector = String(sourceConfig.articleLinkSelector ?? "").trim();
  const selectors = Array.isArray(sourceConfig.articleLinkSelectors)
    ? sourceConfig.articleLinkSelectors.map(String).map((value: string) => value.trim()).filter(Boolean)
    : selector
      ? [selector]
      : [];
  const allowPatterns = Array.isArray(sourceConfig.allowPatterns)
    ? sourceConfig.allowPatterns.map(String)
    : Array.isArray(sourceConfig.allowlist)
      ? sourceConfig.allowlist.map(String)
      : [];
  const denyPatterns = Array.isArray(sourceConfig.denyPatterns)
    ? sourceConfig.denyPatterns.map(String)
    : Array.isArray(sourceConfig.denylist)
      ? sourceConfig.denylist.map(String)
      : [];
  const sameDomainOnly = Boolean(sourceConfig.sameDomainOnly ?? false);
  const linkLimit = Math.max(1, Math.min(Number(sourceConfig.linkLimit ?? 25), 100));
  const fallbackSelectors = Array.isArray(sourceConfig.fallbackSelectors)
    ? sourceConfig.fallbackSelectors.map(String).map((value: string) => value.trim()).filter(Boolean)
    : selectors.length > 0
      ? ["article a[href]"]
      : ["article a[href]", "main a[href]"];
  const scrapeRssFallback = sourceConfig.scrapeRssFallback === undefined ? true : Boolean(sourceConfig.scrapeRssFallback);
  const rssFallbackUrls = Array.isArray(sourceConfig.rssFallbackUrls)
    ? [...new Set(sourceConfig.rssFallbackUrls.map(String).map((value: string) => value.trim()).filter(Boolean))].slice(0, 5)
    : [];
  const jsRender = Boolean(sourceConfig.jsRender);
  const resolveArticleDates = sourceConfig.resolveArticleDates === undefined ? true : Boolean(sourceConfig.resolveArticleDates);
  const requirePublishedAt = Boolean(sourceConfig.requirePublishedAt ?? false);
  const articleDateConcurrency = Math.max(1, Math.min(Number(sourceConfig.articleDateConcurrency ?? 2), 6));
  const stopAfterOutOfRangeStreak = Math.max(0, Math.min(Number(sourceConfig.stopAfterOutOfRangeStreak ?? 8), 25));
  const warnings: string[] = [];
  const errors: string[] = [];
  const records: ConnectorResult["records"] = [];
  const attemptedRssFallbackUrls = new Set<string>();
  const now = new Date();
  const listUrls = expandListUrlTemplates(configuredListUrls, now, env.INGEST_LOOKBACK_DAYS);
  const window = ingestionWindowUtc(now, env.INGEST_LOOKBACK_DAYS);
  const windowBounds = ingestionWindowBoundsUtc(now, env.INGEST_LOOKBACK_DAYS);

  if (!listUrls.length) {
    return { records: [], warnings: [], errors: ["Missing listUrls scrape config"] };
  }

  const tryConfiguredRssFallback = async (listUrl: string): Promise<boolean> => {
    const candidateErrors: string[] = [];
    for (const fallbackUrl of rssFallbackUrls) {
      if (attemptedRssFallbackUrls.has(fallbackUrl)) continue;
      attemptedRssFallbackUrls.add(fallbackUrl);
      if (!(await checkCanFetch(fallbackUrl))) {
        warnings.push(`robots_audit:rss_fallback_disallowed:${fallbackUrl}`);
        continue;
      }
      const feedResult = await runFetchRss({ url: fallbackUrl }, sourceName);
      for (const text of feedResult.warnings) {
        warnings.push(`scrape_configured_rss_fallback:${listUrl}:${text}`);
      }
      candidateErrors.push(...feedResult.errors.map((text) => `scrape_configured_rss_fallback:${listUrl}:${text}`));
      if (feedResult.records.length === 0) continue;

      warnings.push(`scrape_configured_rss_fallback_used:${listUrl}:${fallbackUrl}`);
      for (const item of feedResult.records) {
        records.push({
          ...item,
          payload: {
            ...(item.payload ?? {}),
            sourceName,
            listUrl,
            fallbackUrl,
            via: "configured_rss_fallback",
          },
        });
      }
      return true;
    }
    errors.push(...candidateErrors);
    return false;
  };

  const listPageFailures: string[] = [];

  for (const listUrl of listUrls.slice(0, 3)) {
    if (!(await checkCanFetch(listUrl))) {
      warnings.push(`robots_audit:list_disallowed:${listUrl}`);
      continue;
    }

    const extracted = await retrieveUrls({
      query: listUrl,
      selectors: selectors.length ? selectors : undefined,
      jsRender,
      sameDomainOnly,
      allowPatterns,
      denyPatterns,
      limit: linkLimit,
    });

    if (extracted.blocked) {
      warnings.push(`source_blocked:${listUrl}:${extracted.blockedReason ?? "unknown"}`);
      if (scrapeRssFallback && await tryConfiguredRssFallback(listUrl)) break;
      listPageFailures.push(listUrl);
      continue;
    }

    let responseLinks = extracted.response;

    if (!responseLinks.length && selectors.length > 0 && fallbackSelectors.length > 0) {
      const fallbackLinks = extracted.html ? extractUrlsFromHtml({
        html: extracted.html,
        baseUrl: extracted.url,
        selectors: fallbackSelectors,
        sameDomainOnly,
        allowPatterns,
        denyPatterns,
        limit: linkLimit,
      }) : [];
      if (fallbackLinks.length > 0) {
        responseLinks = fallbackLinks;
        warnings.push(`selector_fallback_used:${listUrl}:selectors:${fallbackSelectors.join("|")}`);
      }
    }

    // Enhancement: when a page is configured as scrape but only exposes a feed link,
    // fallback to RSS discovery and ingest from that feed.
    if (!responseLinks.length && scrapeRssFallback && extracted.html) {
        const feedCandidates = discoverFeedCandidatesFromHtml(extracted.html, extracted.url);
        for (const feedUrl of feedCandidates) {
          const feedResult = await runFetchRss({ url: feedUrl }, sourceName);
          for (const text of feedResult.warnings) {
            warnings.push(`scrape_rss_fallback:${listUrl}:${text}`);
          }
          for (const text of feedResult.errors) {
            errors.push(`scrape_rss_fallback:${listUrl}:${text}`);
          }
          if (feedResult.records.length > 0) {
            warnings.push(`scrape_rss_fallback_used:${listUrl}:${feedUrl}`);
            for (const item of feedResult.records) {
              records.push({
                ...item,
                payload: { ...(item.payload ?? {}), sourceName, listUrl, via: "rss_fallback" },
              });
            }
            responseLinks = [];
            break;
          }
        }
    }

    if (!responseLinks.length && scrapeRssFallback && rssFallbackUrls.length > 0) {
      if (await tryConfiguredRssFallback(listUrl)) break;
    }

    if (!responseLinks.length) {
      // If RSS fallback already added records for this list page, don't mark as hard error.
      const alreadyAddedFromRss = records.some((item) => {
        const payload = item.payload && typeof item.payload === "object" ? (item.payload as Record<string, unknown>) : {};
        return String(payload.listUrl ?? "") === listUrl && String(payload.via ?? "") === "rss_fallback";
      });
      if (!alreadyAddedFromRss) {
        listPageFailures.push(listUrl);
      }
      continue;
    }

    // Best-effort: resolve missing publishedAt by fetching each article page for meta tags.
    // We also stop early after N consecutive out-of-range items (list pages are typically reverse-chronological).
    const links: typeof responseLinks = [];
    let earlyStopState: OutOfRangeEarlyStopState = { sawInOrAfterWindowStart: false, outOfRangeStreak: 0, stopped: false };

    for (let offset = 0; offset < responseLinks.length; offset += articleDateConcurrency) {
      const batch = responseLinks.slice(offset, offset + articleDateConcurrency);
      const resolvedBatch = resolveArticleDates
        ? await Promise.all(
            batch.map(async (link) => {
              if (link.publishedAt) return link;
              const resolved = await resolvePublishedAtFromArticleUrl({ url: link.href, jsRender: false });
              if (resolved.blocked) {
                warnings.push(`article_blocked:${link.href}:${resolved.blockedReason ?? "unknown"}`);
                return { ...link, publishedAt: null };
              }
              return {
                ...link,
                title: resolved.title || link.title || null,
                publishedAt: resolved.publishedAt,
              };
            }),
          )
        : batch;

      for (const link of resolvedBatch) {
        links.push(link);

        if (!link.publishedAt) {
          // Unknown dates shouldn't trip early-stop logic.
          continue;
        }

        earlyStopState = updateOutOfRangeEarlyStopState({
          state: earlyStopState,
          publishedAtEpochMs: link.publishedAt.getTime(),
          windowStartEpochMs: windowBounds.startInclusive.getTime(),
          threshold: stopAfterOutOfRangeStreak,
        });
        if (earlyStopState.stopped) break;
      }

      if (earlyStopState.stopped) break;
    }

    const earlyStopTruncatedList = earlyStopState.stopped && links.length < responseLinks.length;
    if (earlyStopTruncatedList) {
      warnings.push(
        `early_stop:out_of_range_streak:${earlyStopState.outOfRangeStreak}:threshold:${stopAfterOutOfRangeStreak}:window:${window.startDate}..${window.endDate}:window_epoch:${windowBounds.startInclusive.getTime()}..${windowBounds.endExclusive.getTime()}`,
      );
    }

    for (const link of links) {
      const articleUrl = link.href;
      if (isPaginationLikeUrl(articleUrl) || isPaginationLikeTitle(link.title)) {
        warnings.push(`list_page_skipped:${articleUrl}`);
        continue;
      }

      if (!(await canFetch(articleUrl))) {
        warnings.push(`robots_audit:article_disallowed:${articleUrl}`);
        continue;
      }

      if (requirePublishedAt && !link.publishedAt) {
        warnings.push(`published_at_missing:${articleUrl}`);
        continue;
      }

      records.push({
        externalId: articleUrl,
        title: (link.title || "").trim() || articleUrl,
        url: articleUrl,
        // Best-effort: infer published date from URL patterns or list-card time tags.
        // This is important for correct ingestion window filtering (date-only).
        publishedAt: link.publishedAt ?? undefined,
        summary: undefined,
        payload: { sourceName, listUrl },
      });
    }
  }

  if (records.length === 0) {
    for (const failedUrl of listPageFailures) {
      errors.push(`Could not fetch list page: ${failedUrl}`);
    }
  } else {
    for (const failedUrl of listPageFailures) {
      warnings.push(`list_url_fallback_used:${failedUrl}`);
    }
  }

  return { records, warnings, errors };
}
