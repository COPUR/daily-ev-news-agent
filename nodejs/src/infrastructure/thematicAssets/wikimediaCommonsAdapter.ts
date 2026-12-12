import {
  PoliteRateLimiter,
  ThematicAssetConfigError,
  withRateLimitedRetries,
  type AssetSourceAdapter,
  type ThematicAssetCandidate,
} from "../../services/thematicAssets/index.js";

function assertSafeDownloadUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(String(raw ?? "").trim());
  } catch {
    throw new ThematicAssetConfigError("Asset downloadUrl must be a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ThematicAssetConfigError("Asset downloadUrl must use http or https");
  }
  if (parsed.username || parsed.password) {
    throw new ThematicAssetConfigError("Asset downloadUrl must not embed credentials");
  }
  return parsed.toString();
}

export interface WikimediaCommonsAdapterOptions {
  apiUrl?: string;
  userAgent: string;
  maxRequestsPerMinute: number;
  minDelayMs: number;
  maxRetries: number;
  baseBackoffMs: number;
  maxBackoffMs?: number;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface WikimediaImageInfo {
  url?: string;
  mime?: string;
  width?: number;
  height?: number;
  extmetadata?: Record<string, { value?: unknown }>;
}

interface WikimediaPage {
  pageid?: number;
  title?: string;
  canonicalurl?: string;
  imageinfo?: WikimediaImageInfo[];
}

function stripHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export class WikimediaCommonsAdapter implements AssetSourceAdapter {
  readonly name = "wikimedia";
  private readonly apiUrl: string;
  private readonly userAgent: string;
  private readonly limiter: PoliteRateLimiter;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep?: (ms: number) => Promise<void>;

  constructor(options: WikimediaCommonsAdapterOptions) {
    this.apiUrl = options.apiUrl ?? "https://commons.wikimedia.org/w/api.php";
    this.userAgent = options.userAgent;
    this.maxRetries = options.maxRetries;
    this.baseBackoffMs = options.baseBackoffMs;
    this.maxBackoffMs = options.maxBackoffMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep;
    this.limiter = new PoliteRateLimiter({
      maxRequestsPerMinute: options.maxRequestsPerMinute,
      minDelayMs: options.minDelayMs,
      nowMs: options.nowMs,
      sleep: options.sleep,
    });
  }

  async search(query: string, limit: number): Promise<ThematicAssetCandidate[]> {
    const url = new URL(this.apiUrl);
    url.searchParams.set("action", "query");
    url.searchParams.set("format", "json");
    url.searchParams.set("generator", "search");
    url.searchParams.set("gsrnamespace", "6");
    url.searchParams.set("gsrsearch", query);
    url.searchParams.set("gsrlimit", String(Math.max(1, Math.min(50, Math.trunc(limit)))));
    url.searchParams.set("prop", "info|imageinfo");
    url.searchParams.set("inprop", "url");
    url.searchParams.set("iiprop", "url|extmetadata|mime|size");

    const data = await withRateLimitedRetries<{ query?: { pages?: Record<string, WikimediaPage> } }>(
      this.limiter,
      {
        maxRetries: this.maxRetries,
        baseBackoffMs: this.baseBackoffMs,
        maxBackoffMs: this.maxBackoffMs,
        sleep: this.sleep,
      },
      () =>
        this.fetchImpl(url.toString(), {
          method: "GET",
          headers: {
            Accept: "application/json",
            "User-Agent": this.userAgent,
          },
        }),
      (res) => res.json() as Promise<{ query?: { pages?: Record<string, WikimediaPage> } }>,
    );

    const pages = Object.values(data.query?.pages ?? {});
    const candidates: ThematicAssetCandidate[] = [];

    for (const page of pages) {
      const info = page.imageinfo?.[0];
      if (!info?.url) continue;
      let safeDownloadUrl: string;
      try {
        safeDownloadUrl = assertSafeDownloadUrl(info.url);
      } catch {
        continue;
      }
      const meta = info.extmetadata ?? {};
      const licence = stripHtml(meta.LicenseShortName?.value);
      const licenceUrl = stripHtml(meta.LicenseUrl?.value);
      const author = stripHtml(meta.Artist?.value) || "Wikimedia contributor";
      const cleanTitle = String(page.title ?? "").replace(/^File:/i, "").trim();
      const attribution = `${author} (${licence || "unverified"})`;
      const mime = String(info.mime ?? "image/jpeg").toLowerCase();

      candidates.push({
        id: String(page.pageid ?? cleanTitle),
        source: this.name,
        mediaType: mime.startsWith("video/") ? "video" : "image",
        title: cleanTitle,
        sourceUrl: String(page.canonicalurl ?? safeDownloadUrl),
        downloadUrl: safeDownloadUrl,
        licence,
        licenceUrl,
        author,
        attribution,
        contentType: mime,
        width: info.width,
        height: info.height,
      });
    }
    return candidates;
  }

  async download(candidate: ThematicAssetCandidate): Promise<Buffer> {
    const safeUrl = assertSafeDownloadUrl(candidate.downloadUrl);
    return withRateLimitedRetries<Buffer>(
      this.limiter,
      {
        maxRetries: this.maxRetries,
        baseBackoffMs: this.baseBackoffMs,
        maxBackoffMs: this.maxBackoffMs,
        sleep: this.sleep,
      },
      () =>
        this.fetchImpl(safeUrl, {
          method: "GET",
          headers: { "User-Agent": this.userAgent },
        }),
      async (res) => Buffer.from(await res.arrayBuffer()),
    );
  }
}
