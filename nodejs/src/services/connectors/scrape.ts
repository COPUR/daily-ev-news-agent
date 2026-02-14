import axios from "axios";
import type { ConnectorResult } from "../../types/domain.js";
import { env } from "../../config/env.js";
import * as cheerio from "cheerio";
import { fetchWebsiteHtml, urlRetrievalTool } from "../retrievalTools.js";

function isoDateUtc(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function ingestionWindowUtc(now: Date, daysBack: number): { startDate: string; endDate: string } {
  const midnightUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(midnightUtc.getTime() - Math.max(0, Math.floor(daysBack)) * 24 * 60 * 60 * 1000);
  return { startDate: isoDateUtc(start), endDate: isoDateUtc(midnightUtc) };
}

async function canFetch(url: string): Promise<boolean> {
  try {
    const parsed = new URL(url);
    const robotsUrl = `${parsed.protocol}//${parsed.host}/robots.txt`;
    const response = await axios.get(robotsUrl, {
      timeout: env.REQUEST_TIMEOUT_SECONDS * 1000,
      headers: { "User-Agent": env.USER_AGENT },
      validateStatus: () => true,
    });

    if (response.status >= 400) {
      return true;
    }

    const content = String(response.data ?? "");
    const lines = content.split(/\r?\n/);
    let wildcard = false;
    const disallowed: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.toLowerCase().startsWith("user-agent:")) {
        wildcard = trimmed.split(":")[1]?.trim() === "*";
      }
      if (wildcard && trimmed.toLowerCase().startsWith("disallow:")) {
        const value = trimmed.split(":")[1]?.trim() ?? "";
        if (value) {
          disallowed.push(value);
        }
      }
    }

    return !disallowed.some((rule) => parsed.pathname.startsWith(rule));
  } catch {
    return true;
  }
}

function parsePublishedAtFromArticleHtml(html: string, finalUrl: string): Date | null {
  try {
    const $ = cheerio.load(html);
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
      const parsed = new Date(candidate);
      if (Number.isFinite(parsed.getTime())) return parsed;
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

async function resolvePublishedAtFromArticleUrl(args: { url: string; jsRender?: boolean }): Promise<{
  publishedAt: Date | null;
  blocked: boolean;
  blockedReason: string | null;
  finalUrl: string;
}> {
  const fetched = await fetchWebsiteHtml(args.url, { jsRender: args.jsRender });
  if (!fetched.html) {
    return { publishedAt: null, blocked: fetched.blocked, blockedReason: fetched.blockedReason, finalUrl: fetched.finalUrl };
  }
  return {
    publishedAt: parsePublishedAtFromArticleHtml(fetched.html, fetched.finalUrl),
    blocked: fetched.blocked,
    blockedReason: fetched.blockedReason,
    finalUrl: fetched.finalUrl,
  };
}

export async function fetchScrape(
  sourceConfig: Record<string, unknown>,
  sourceName: string,
): Promise<ConnectorResult> {
  const listUrls = Array.isArray(sourceConfig.listUrls) ? sourceConfig.listUrls.map(String) : [];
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
  const jsRender = Boolean(sourceConfig.jsRender);
  const resolveArticleDates = sourceConfig.resolveArticleDates === undefined ? true : Boolean(sourceConfig.resolveArticleDates);
  const requirePublishedAt = Boolean(sourceConfig.requirePublishedAt ?? false);
  const articleDateConcurrency = Math.max(1, Math.min(Number(sourceConfig.articleDateConcurrency ?? 2), 6));
  const stopAfterOutOfRangeStreak = Math.max(0, Math.min(Number(sourceConfig.stopAfterOutOfRangeStreak ?? 8), 25));
  const warnings: string[] = [];
  const errors: string[] = [];
  const records: ConnectorResult["records"] = [];
  const now = new Date();
  const window = ingestionWindowUtc(now, env.INGEST_LOOKBACK_DAYS);

  if (!listUrls.length) {
    return { records: [], warnings: [], errors: ["Missing listUrls scrape config"] };
  }

  for (const listUrl of listUrls.slice(0, 3)) {
    if (!(await canFetch(listUrl))) {
      warnings.push(`robots_audit:list_disallowed:${listUrl}`);
      continue;
    }

    const extracted = await urlRetrievalTool({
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
    }

    if (!extracted.response.length) {
      errors.push(`Could not fetch list page: ${listUrl}`);
      continue;
    }

    // Best-effort: resolve missing publishedAt by fetching each article page for meta tags.
    // We also stop early after N consecutive out-of-range items (list pages are typically reverse-chronological).
    const links: typeof extracted.response = [];
    let outOfRangeStreak = 0;
    let stoppedEarly = false;

    for (let offset = 0; offset < extracted.response.length; offset += articleDateConcurrency) {
      const batch = extracted.response.slice(offset, offset + articleDateConcurrency);
      const resolvedBatch = resolveArticleDates
        ? await Promise.all(
            batch.map(async (link) => {
              if (link.publishedAt) return link;
              const resolved = await resolvePublishedAtFromArticleUrl({ url: link.href, jsRender: false });
              if (resolved.blocked) {
                warnings.push(`article_blocked:${link.href}:${resolved.blockedReason ?? "unknown"}`);
                return { ...link, publishedAt: null };
              }
              return { ...link, publishedAt: resolved.publishedAt };
            }),
          )
        : batch;

      for (const link of resolvedBatch) {
        links.push(link);

        if (!link.publishedAt) {
          // Unknown dates shouldn't trip early-stop logic.
          continue;
        }

        const dateOnly = isoDateUtc(link.publishedAt);
        if (dateOnly < window.startDate) {
          outOfRangeStreak += 1;
        } else {
          outOfRangeStreak = 0;
        }

        if (stopAfterOutOfRangeStreak > 0 && outOfRangeStreak >= stopAfterOutOfRangeStreak) {
          stoppedEarly = true;
          break;
        }
      }

      if (stoppedEarly) break;
    }

    if (stoppedEarly) {
      warnings.push(`early_stop:out_of_range_streak:${stopAfterOutOfRangeStreak}:window:${window.startDate}..${window.endDate}`);
    }

    for (const link of links) {
      const articleUrl = link.href;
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
        publishedAt: link.publishedAt ?? now,
        summary: undefined,
        payload: { sourceName, listUrl },
      });
    }
  }

  return { records, warnings, errors };
}
